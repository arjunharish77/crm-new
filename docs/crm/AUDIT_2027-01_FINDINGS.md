# Full audit, January 2027: every finding that is not a security detail

Generated on 1 Jan 2027 from the audit parts. Summary, method, fix order and the security items (one line each) are in [AUDIT_2027-01.md](AUDIT_2027-01.md). The entries marked "release A" are built, locally tested and reviewed on 1 Jan 2027; not committed; everything else is open. The text below is the finding as it was found.

Where an entry says "as written per item" or points to a part file, the detail is in that part's own file in the private audit folder on the owner's machine (`~/Unnatify-Audit-2027-01/`). Ids such as ENT-02 or OPS-13 that appear in a fix text belong to findings kept in that folder.

Each entry: id, the release it is assigned to (roadmap in AUDIT_2027-01.md §5), severity, effort (S = under half a day, M = up to 2 days, L = more), whether BACKLOG already had it, the finding, the fix required, and where in the code. "Tested" means the auditor reproduced it on a local test database or in a local browser; otherwise it was found by reading the code.

## Database

**DB-01** · release O · Medium (High only from the day row-level security is switched on (phase F); no effect today) · effort L · known before: partly · tested

Switching row-level security on makes every expression index and every text-search index unusable

- Fix: before RLS is switched on, (a) replace expression indexes used for equality with stored columns (normalised email, phone digits, status key) and plain indexes on them (text equality is leakproof); BACKLOG already lists "F2 normalised email column" as a prerequisite, the same is needed for phone, name, company and the status key; (b) mark the app's own pure function `crm_lead_status_key` `LEAKPROOF` (needs the admin login) if it stays; (c) decide how text search runs under RLS (trigram `ILIKE` cannot be made leakproof): for example keep the search statements on the system path with the workspace condition written in the SQL, as today; (d) add the plan checks in the audit's own test script to the RLS smoke so a sequential scan fails CI.
- Where: `src/lib/db/query.ts:36-39`

**DB-02** · release I · Medium · effort M · known before: no · tested

Lead list: sorting or filtering by "Last activity" or "Next task" runs one sub-query per lead of the workspace

- Fix: keep the last activity time (and the next open task's due time) on the lead row, maintained where activities and tasks are written, with an index `("tenantId", "lastActivityAt" desc nulls last, "createdAt" desc) where "mergedIntoId" is null`. Tested on the audit database: sort 4,462 ms → 0.09 ms; filter count 2,777 ms → 40 ms. A cheaper first step with no schema change: join one grouped pass over `Activity` instead of a sub-query per lead (4,462 ms → 761 ms). The sort sub-query also lacks the workspace condition (it uses the `Activity_lead_link` index); add it when rewriting.
- Where: `src/lib/repositories/leads-postgres.ts:124`, `src/lib/repositories/opportunities-postgres.ts`

**DB-03** · release I · Medium · effort M · known before: no · tested

Lead status: filter, sort and the status chips call a function on every lead; the status-group filter also looks up a table per lead

- Fix: store the normalised key in its own column on `Lead` (set on write; one-time backfill) and index `("tenantId", "statusKey", "createdAt" desc)`; resolve a group to its list of keys once per request and filter with `= any(…)`. Tested with an expression index: one status 247 ms → 36 ms (count), page 0.03 ms; group 1,904 ms → 8.9 ms. The chips need the stored column (or a 30–60 second cache per user): an expression index did not help them.
- Where: `src/lib/repositories/leads-postgres.ts:116`

**DB-04** · release I · Medium · effort M · known before: no · tested

Custom-field filters run a sub-query per record, and the value indexes do not include the field

- Fix: write the condition as a semi-join (`id in (select "recordId" from "CustomFieldValue" where "tenantId" = … and "fieldDefinitionId" = … and "valueString" = …)`) and add indexes `("tenantId", "fieldDefinitionId", "valueString", "recordId")`, and the same for `"valueNumber"` and `"valueDate"`; then drop the three workspace+value indexes and the `objectType` one. Tested: count 1,470 ms → 98 ms (rewrite only) → 29 ms (with the index); page 2 ms. "Is empty" and "not equals" need `not exists` forms.
- Where: `src/lib/repositories/custom-field-values-postgres.ts:372`

**DB-05** · release I · Medium · effort L · known before: no · tested

Record access ("own", "team", hierarchy, shares) is written so that the planner must scan; `Lead` has no index on owner

- Fix: resolve "who I can see" once per request into an array of user ids (self, reports from the hierarchy, team members) and the shared record ids into a second array, then filter with `"ownerId" = any($ids) or id = any($shared)`; add `("tenantId", "ownerId", "createdAt" desc) where "mergedIntoId" is null` on `Lead` (and check the same on `Opportunity`, which has `(tenantId, ownerId)`). Tested: agent lead count 77 ms → 4.6 ms. For activities, select through the visible leads and opportunities as two arms (`union`) instead of `exists … or exists …` on every activity: 1,090 ms → 277 ms. A GIN index on `"RecordShare"."sharedUserIds"` becomes necessary when shares pass a few thousand rows per workspace.
- Where: `src/lib/server/record-scope.ts:57-62`, `src/lib/repositories/activities-postgres.ts`, `src/lib/server/whatsapp/access.ts`, `src/lib/server/whatsapp/inbox.ts:64-76`

**DB-06** · release I · Medium · effort M · known before: no · tested

Search: global search scans whole tables; phone search and activity-notes search have no index

- Fix: add a trigram index on the digits expression (`gin (regexp_replace(coalesce(phone,''),'\D','','g') gin_trgm_ops)`, or better on a stored digits column, see DB-01): tested 1,315 ms → 0.4 ms. For notes either a trigram index on `"Activity".notes` (tested 982 ms → 0.02 ms; 32 MB on the test data, expect 30–50% of the table's size on real notes) or leave notes out of the global search and search them only inside one lead. Require 3 characters before searching and cancel the previous search when the user types on.
- Where: `src/lib/server/crm.ts:2654-2790`, `src/lib/repositories/leads-postgres.ts:389-401`

**DB-07** · release I · Medium · effort L · known before: partly · tested

Reports read up to 300,000 rows per data set into the web process and add them up there

- Fix: move the heavy reports to SQL aggregation (`group by` in the database, only totals returned), or to the existing roll-up tables (`ReportRollup`, `reports.processRollups`) refreshed by the worker; until then run them in the worker with a cached result and a "last refreshed" time, and cap concurrent report runs per workspace.
- Where: `src/lib/server/report-too-large.ts:4`, `src/lib/server/reporting-query.ts`, `src/lib/server/inbuilt-reports.ts`, `src/lib/repositories/leads-postgres.ts:454-475`

**DB-08** · release I · Medium · effort S · known before: no · tested

Call log: no index for the list's order; some look-ups by lead cannot use the index

- Fix: `create index … on "TelephonyCallLog" ("tenantId", "startedAt" desc)` (tested: 209 ms → 0.4 ms); also `("tenantId", "agentId", "startedAt" desc)` for the agent's own list; in the look-ups cast the parameter (`"leadId" = $2::uuid`), never the column; in the long run make the three columns `text` like the keys they point to and add the foreign keys (today a call can point to a lead that no longer exists).
- Where: `src/lib/server/telephony-settings.ts:253`, `src/lib/server/booking/sweep.ts:47`, `src/lib/server/capture/agency-page.ts:146`

**DB-09** · release I · Medium · effort M · known before: no · tested

Every list page runs an exact `count(*)` over everything that matches

- Fix: count up to a cap (`select count(*) from (select 1 … limit 10001) x`: 25 ms → 1.2 ms) and show "10,000+"; fetch the count only for the first page of a filter and reuse it while paging; for exports and API paging use keyset paging (the audience functions in `leads-postgres.ts:932` already do).
- Where: `src/lib/repositories/leads-postgres.ts:479`

**DB-10** · release D · Medium · effort M · known before: no · tested

Each API request runs about a dozen statements just to load the signed-in user

- Fix: keep the loaded user context in the web process for a short time (for example 30 seconds, keyed by session id, dropped when a role, template, user or workspace setting is saved), or combine the nine reads into one statement.
- Where: `src/lib/server/auth.ts:150-222`, `src/lib/repositories/auth-admin-postgres.ts:302-330`, `src/lib/server/sessions.ts`

**DB-11** · release A · Medium · effort S · known before: no · tested

The worker process exits when PostgreSQL closes an idle connection

- Fix: `pool.on("error", …)` on all three pools that logs and reports to Sentry and does not throw (the dead client is already removed by the pool).
- Where: `src/lib/db/pool.ts:28-60`, `apps/communications/src/db.ts:21`, `scripts/worker.ts`

**DB-12** · release I · Medium · effort M · known before: partly · read

Tables that only grow: no clean-up for several high-volume ones; no partitioning anywhere

- Fix: add rules to `HOUSEKEEPING_RULES` for the log-like tables (for example notifications read more than 90 days ago, webhook and push attempts after 90 days, form progress after 30 days, automation executions after 180 days); give `AuditLog` a platform default retention (or move rows older than N months to compressed files in S3); partition `AuditLog`, `Activity` and the message tables by month before they pass about 50 million rows, so old months can be detached instead of deleted.
- Where: `src/lib/server/housekeeping.ts:10-36`, `src/lib/repositories/retention-postgres.ts:100-135`

**DB-13** · release I · Medium · effort S · known before: partly · tested

Deleting records: 366 foreign keys have no index on the child side

- Fix: partial indexes `on "Note" ("leadReferenceId") where "leadReferenceId" is not null` (and the two others), and on the `leadId` / `opportunityId` columns of the tables named above; nothing needed for the `User` columns while users are only deactivated.
- Where: `migrations/0109_note_entity_foreign_keys.sql`

**DB-15** · release I · Medium · effort M · known before: partly · read

Migrations: index builds and data changes run while the site is stopped, inside one transaction per file; no way back except a restore

- Fix: let the runner apply a file marked "no transaction" statement by statement so `create index concurrently` and `validate constraint` can run with the site up (before the stop); add the three lint rules; validate the six constraints in a quiet hour; keep migrations additive in the release that follows them (expand, then contract in a later release) and write that rule into WORKING_RULES.
- Where: `scripts/db-migrate-local.js:126-160`, `scripts/check-migrations-lint.ts:262-271`, `deploy/vps/scripts/deploy.sh`, `docs/ops/OPERATIONS.md`

**DB-14** · release I · Low · effort S · known before: partly · read

Write cost: the main tables carry many indexes, several of them duplicates or never useful

- Fix: drop the 8 exact duplicates and the prefix duplicates in one migration; decide the rest from `pg_stat_user_indexes` on production (query under "To settle on production").

**DB-16** · release I · Low · effort S · known before: partly · tested

A notification longer than about 8,000 bytes fails to save (unless the out-of-band fix is on production)

- Fix: put the id-only trigger function into a normal migration (the reader already understands ids, according to the file's header); cap title/message length where notifications are created.
- Where: `migrations/0017_export_requests_and_queue_notifications.sql:73-102`, `deploy/vps/sql/notifications-id-payload.sql`

**DB-17** · release I · Low · effort S · known before: partly · tested

PostgreSQL settings: JIT left on, no statement statistics, slow-query log short-lived

- Fix: `jit=off`; `shared_preload_libraries=pg_stat_statements` with `pg_stat_statements.track=top` (needs one restart) and a weekly look at the top 20 by total time; `track_io_timing=on`; `idle_in_transaction_session_timeout=60s`; per-table autovacuum settings for the queue-like tables once they are busy (`CommunicationOutbox`, `WhatsAppMessage`, `WebhookOutbox`, `FirstCall`, `CaptureEvent`: `autovacuum_vacuum_scale_factor=0.01`, a threshold of a few thousand rows).
- Where: `deploy/vps/docker-compose.yml`

**DB-19** · release C · Low · effort M · known before: partly · read

Schema soundness: types, missing checks and missing foreign keys

- Fix: `numeric` for the two money columns; `timestamptz` for the nine columns; checks (added `NOT VALID`, then validated) for the status columns; foreign keys with `on delete set null` for the call-log and notification columns; primary keys on the two roll-up tables.

**DB-21** · release I · Low · effort S · known before: partly · read

No lock timeout on application sessions; no retry on deadlock

- Fix: `lock_timeout` of 5–10 s as a pool option for web (leave the worker longer); one automatic retry in `withTransaction` for SQLSTATE 40P01 and 40001 when the caller says the work is safe to repeat; `query_timeout` slightly above the statement timeout.
- Where: `src/lib/db/pool.ts:28-60`, `src/lib/db/transaction.ts`, `src/lib/server/comm-projection.ts:188-189`

**DB-22** · release I · Low · effort S · known before: partly · read

Pool use: one request can take 7 or more of the 20 connections; nothing sits in front of PostgreSQL

- Fix: fix the slow statements first (they hold the connections); limit parallel statements per request to 3–4 with a small helper; alert on pool waiting count (`pool.waitingCount`) in the health endpoint.
- Where: `src/lib/db/pool.ts`, `src/lib/repositories/leads-postgres.ts:478-492`, `src/lib/server/crm.ts:2716`

**DB-23** · release O · Low · effort M · known before: partly · tested

With RLS on, every statement becomes five round trips, one of them a catalog query

- Fix: keep the check, but run one request's statements in one transaction (one `begin`, one check, one `set_config` per request instead of per statement), or check the role once per connection checkout and again after any error. The report file `WP-3P-FIXES-REPORT` chose "not cached" on purpose; per-request is a middle way.
- Where: `src/lib/db/query.ts:76-86`, `src/lib/db/transaction.ts:33-60`, `src/lib/db/runtime-role.ts`

**DB-24** · release I · Low · effort S · known before: no · read

45 tables have a workspace column but no index that starts with it

- Fix: add a workspace-leading index to the ones that can grow (`Notification ("tenantId", "userId", "createdAt" desc)`, `InternalTicketMessage ("tenantId", "ticketId", …)`, `MarketingCampaignAudienceSnapshotMember`); leave the settings tables.

**DB-25** · release I · Low · effort M · known before: no · read

Code patterns: statements inside loops (392 places), `select *` (83 places)

- Fix: turn the per-row updates of the jobs into one statement with `= any($ids)` or `unnest` where the values differ; name columns instead of `select *` on `Lead`, `Opportunity` and `Case`.
- Where: `src/lib/repositories/dashboard-tabs-postgres.ts:100-103,295-303`, `src/lib/repositories/tasks-postgres.ts:1191-1193`, `src/lib/repositories/cases-postgres.ts:1085-1096`, `src/lib/repositories/applications-postgres.ts:620-634`

**DB-18** · release L · Info · effort M · known before: yes · read

Backups are logical dumps once a night; no point-in-time recovery

- Fix: as already planned ("about 10 customers"): WAL archiving to the backup bucket (`pgBackRest` or `wal-g`) for point-in-time recovery; time one full rebuild.
- Where: `deploy/vps/scripts/backup-offsite.sh`, `backup-restore-test.sh`

**DB-20** · release I · Info · effort S · known before: no · read

Duplicate rules make lead writes of one workspace take turns

- Fix: nothing now; keep lead writes in short transactions, lower `idle_in_transaction_session_timeout` (DB-17), and log lock waits over 1 s (already on: `log_lock_waits`).

## Server speed and reliability

**BE-101** · release E · High · effort M · known before: partly · read

A save waits for its automations, and the automation trigger is lost if the web process stops

- Fix: store the trigger with the save, in the same transaction (one row per event: workspace, event, record, the changed values), and let the worker run it. The table, its claim, the fair turns between workspaces and the run history already exist for the overflow path (`AutomationEventBacklog`, `processAutomationEventBacklog`): send every event through it, with the worker job at 5 seconds instead of 15, or wake it at once. As a first small step, move the tail behind the answer with Next's `after()`, as the WhatsApp, Meta and Plivo routes already do (`src/app/api/communications/webhooks/whatsapp/[connectionId]/route.ts`); that fixes the waiting but not the loss.
- Where: `src/lib/repositories/leads-postgres.ts:590-597`, `src/lib/repositories/automations-postgres.ts:2772-2825`, `src/lib/server/automation-webhook.ts:13`, `telephony-webhook.ts:196`

**BE-102** · release A · Medium · effort S · known before: no · read

On every restart the web process closes its database pool and exits while requests are still running

- Fix: in the SIGTERM handler, do not exit and do not end the pool at once. Let Next finish the running requests (it calls `process.exit` itself when they are done), and end the pool only after that or after a limit (for example 20 seconds). Set `stop_grace_period: 30s` for `web`. SSE streams never end by themselves, so close them first (send a `retry:` line and close) or the wait always runs to the limit.
- Where: `src/instrumentation.ts:36-52`, `node_modules/next/dist/server/lib/start-server.js:306-379`, `node_modules/pg-pool/index.js:192`, `deploy/vps/docker-compose.yml:114-170`

**BE-103** · release D · Medium · effort M · known before: no · tested

Every signed-in request makes 11 to 12 database queries and 2 Redis round trips before its own work; nothing is cached

- Fix: keep the loaded user per session id in the process for a short time (10 to 15 seconds is enough to cover one page load) and drop it when the user, role, template, module list or workspace status changes (the save functions for these are few; a `pg_notify` already reaches every web process through `realtime-notifications.ts`). The session row check (revoked, expired) should stay on every request, as one query. Without a cache, a second option is one SQL statement that returns everything (12 round trips become 2). Send both rate-limit counters in one pipeline.
- Where: `src/lib/server/auth.ts:138-198`, `src/lib/repositories/auth-admin-postgres.ts:302-372`, `src/lib/server/sessions.ts:117-132`, `src/lib/server/rate-limit.ts:304-328`

**BE-105** · release E · Medium · effort S · known before: partly · read

Large reports are held in the web process's memory, and nothing limits how many run at once

- Fix: a counter in the process for "large report reads in progress" (for example at most 2; the next one waits or gets the existing 422 message), and a lower limit for widgets than for full reports. Lasting fix: aggregate in SQL or run reports of this size as a worker job that stores its result (the rollup tables exist).
- Where: `src/lib/server/report-too-large.ts:1-4`, `src/lib/server/report-scope.ts:199-203`, `deploy/vps/docker-compose.yml:125-132`

**BE-106** · release E · Medium · effort S · known before: no · read

The S3 client and the system SMTP sender have no time limits

- Fix: `new S3Client({ ..., requestHandler: { connectionTimeout: 3000, requestTimeout: 30000 }, maxAttempts: 3 })`, with a longer `requestTimeout` passed per call for large uploads. Add the three nodemailer limits to `system-email.ts` (the values in `smtp-sender.ts` fit).
- Where: `src/lib/storage/s3-storage.ts:50-57`, `node_modules/@smithy/node-http-handler/dist-cjs/index.js:232`, `src/lib/server/system-email.ts:45-56`, `smtp-sender.ts:105-107`

**BE-108** · release E · Medium · effort S · known before: partly · read

Nobody can see how long requests take: no access log, no request timing, no load figures from the app

- Fix: (1) one JSON log line per API request with route pattern, method, status, duration, workspace id, user id and request id. Without a route wrapper this can be done in one place: Caddy's access log in JSON (it sees every request and its duration; keep the query string out, it can hold personal data), which is the planned item B3-4. (2) In the web and worker processes, log event-loop delay (`perf_hooks.monitorEventLoopDelay`) and `process.memoryUsage()` once a minute, and send a warning above a threshold. (3) Log any request slower than 2 seconds from inside the app once a route wrapper exists (BACKLOG, code quality).
- Where: `src/proxy.ts`, `src/lib/server/error-reporting.ts:39`, `src/lib/db/query.ts:55-76`

**BE-109** · release D · Medium · effort S · known before: no · read

Live notification streams: three queries per open stream every 30 seconds, all streams reconnect together after a deploy, no limit per person

- Fix: one re-check per process every 30 seconds for all streams together (one query over the open session ids, one over the workspace ids). Send `retry:` with a random 2 to 15 second value when a stream opens, so reconnects after a restart are spread. Cap streams per user (for example 10; the oldest is closed with a `retry:`).
- Where: `src/app/api/notifications/sse/route.ts:21`

**BE-104** · release D · Low · effort S · known before: yes · read

Workspace settings are read from the database again at every use (module switch, features, time zone, phone country, custom fields)

- Fix: (1) let `assertTenantModule` answer from `user.moduleEntitlements` when the user object has it (add the trial end date to that load for the few keys that need it). (2) One small in-process cache with a 30 to 60 second life for module status, feature flags, time zone, phone country, lead statuses and custom-field definitions, keyed by workspace id, cleared on save.
- Where: `src/lib/server/module-entitlements.ts:56-87`, `src/lib/server/entitlements.ts:19`, `src/lib/server/date-format.ts:194`

**BE-107** · release E · Low · effort S · known before: no · read

Exports, imports and score recomputes have no time limit in the worker

- Fix: a time limit per job type that both reports the job as failed and stops the work (pass an `AbortSignal` into the export and import loops, which already check for "cancelled" between rows), or at least a report after 30 minutes so that the dead-letter row and the Sentry alert appear.
- Where: `scripts/worker.ts:305-367`

**BE-110** · release E · Low · effort M · known before: partly · read

PDF files are drawn on the web process's main thread

- Fix: send the dashboard PDF through the export job like the report PDFs (`exports.ts:903`), or draw PDFs in a `worker_threads` thread.
- Where: `src/lib/server/crm.ts:1322-1357`, `src/lib/server/report-pdf.tsx:286`, `src/app/api/dashboard-tabs/[id]/export/pdf/route.ts`, `src/lib/server/portals/payments/receipt-pdf.tsx:73`

**BE-111** · release E · Low · effort S · known before: no · read

Several downloads load the whole file into memory, two to three times

- Fix: use `openPrivateFile` in the download routes; in `getS3Object` wrap the SDK's bytes (`Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)`) instead of copying.
- Where: `src/lib/storage/s3-storage.ts:113-123`, `src/app/api/case-attachments/[id]/download/route.ts:26`, `src/lib/server/exports.ts:1514`, `src/lib/repositories/applications-postgres.ts:599`

**BE-112** · release E · Low · effort S · known before: no · read

An application document is uploaded to S3 inside a database transaction that holds a lock on the application

- Fix: upload first under a new key, then open the transaction (lock, check the upload request key, insert); delete the object if the transaction fails (the code already deletes on error).
- Where: `src/lib/repositories/applications-postgres.ts:542-556`

**BE-113** · release D · Low · effort S · known before: yes · read

Every lead or opportunity save rewrites all "report copy" rows of the workspace, also when they are already marked stale

- Fix: add `and status <> 'STALE'` to the statement. The request then also no longer needs to wait for it (BE-101).
- Where: `src/lib/repositories/report-rollups-postgres.ts:375-381`

**BE-114** · release E · Low · effort S · known before: no · read

The worker writes a "completed" line for every tick: about 135 lines a minute, which leaves about two days of worker log

- Fix: do not log "completed" for repeating jobs (or only when the result is not empty, or only at debug level); keep it for exports, imports and score jobs. Log a tick that was skipped as "still running".
- Where: `scripts/worker.ts:377-379`, `deploy/vps/docker-compose.yml:9-13`

**BE-115** · release E · Low · effort M · known before: partly · tested

All four job classes share one process and one thread: a long calculation delays every job, and BullMQ may hand running jobs out again

- Fix: run the heavy and ml classes in a second worker container (the classes and their queues are already separate; it is a second service in the compose file with `WORKER_CLASSES=heavy,ml`), and set `lockDuration` to 120 s for those two classes.
- Where: `scripts/worker.ts:556-561`, `report-pdf.tsx:158`, `exports.ts:343`

**BE-116** · release C · Low · effort M · known before: no · read

Only six create routes accept an idempotency key; the browser's own creates have no protection against a second press

- Fix: let `apiFetch` add an `Idempotency-Key` header (one random value per press, reused if the same form is sent again) to POST requests, and let the shared create paths honour it (the table and the conflict answer exist for leads). Part 11 (correct results under load) should decide which creates matter most.
- Where: `src/lib/api.ts:28-38`

**BE-117** · release E · Low · effort S · known before: no · suspected

Possible rare "MAINTENANCE" answers: Node closes idle connections after 5 seconds, Caddy keeps them for 2 minutes

- Fix: set `KEEP_ALIVE_TIMEOUT=130000` for `web` (longer than Caddy's 2 minutes), or `transport http { keepalive 4s }` in the Caddyfile.
- Where: `deploy/vps/docker-compose.yml:130-136`

**BE-118** · release E · Info · effort S · known before: partly · read

What stands in the way of a second web or worker container (for information)

- Fix: none now. Before a second web container: replace the bulk-run wait by a database advisory lock, and clear the two policy caches through `pg_notify`.

## Speed in the browser

**FE-01** · release D · High · effort M · known before: yes · tested

One lead page makes 26 to 27 API calls and about 370 database transactions; 8 of the answers were empty

- Fix: one endpoint for the record page, for example `GET /api/leads/{id}/page`, that returns the lead and the small parts in one answer (contact flags, first-call record, call script, recommended actions, push attempts, forms for this place, open tasks, opportunities, case count, email composer options), each part `null` or `[]` when the feature is off. The activity feed stays its own call (it pages). The setup lists (statuses, activity types, fields, layout) come from the shared cache of FE-06. Result: 26 calls become 4 to 6 on a first visit and 2 inside the app. Do the same for the opportunity page (24 calls measured).
- Where: `src/app/dashboard/leads/[id]/page.tsx:146-160`, `src/components/detail-shell/record-activity-feed.tsx:106,116`, `src/components/leads/contact-flags-card.tsx:56`, `src/components/first-call/lead-strip.tsx:26`

**FE-02** · release A · High · effort S · known before: partly · read

The request ceiling for a whole workspace is about 190 lead pages a minute

- Fix: (1) cut the calls per page (FE-01, FE-03, FE-06), which is the real cause; (2) until then, set the workspace ceiling from the measured figures (people signed in × about 120 a minute) instead of 20 a person; (3) when the browser gets a 429, wait for `Retry-After` and try a read again once before showing an error (`src/lib/api.ts` has no retry of any kind); (4) do not count reads of small setup lists against the ceiling once they are cached.
- Where: `src/lib/server/rate-limit.ts:287`, `src/lib/error-utils.ts:91`

**FE-03** · release D · Medium · effort M · known before: yes · tested

Every full page load makes ten start-up calls before the page's own

- Fix: put all of it in the one answer of `/api/auth/me` (or `/api/session`): person, permissions, module list, workspace settings, personal settings, branding, communications actions, help switch, availability, agent panel, unread WhatsApp count. One call instead of ten. Keep it in memory for the visit; refresh the parts that change through the live stream that is already open (`notification-provider.tsx`).
- Where: `src/lib/client-error-reporting.ts:26`, `src/providers/auth-provider.tsx:40-64`, `src/hooks/use-communications-access.ts:29`, `src/components/help/use-help-visible.ts:9`

**FE-04** · release D · Medium · effort S · known before: no · tested

Nothing is drawn by the server; every page waits for script, then "who am I", then its own calls

- Fix: in steps. (1) Start the page's calls at once instead of after `/api/auth/me`: the session cookie is all the API needs, the page only has to hold back drawing what depends on permissions. This removes one round trip on every page with no server change. (2) Make `src/app/dashboard/layout.tsx` read the session on the server and hand the person to `AuthProvider` as its first value: the frame, menu and header are then in the HTML and `/api/auth/me` disappears from page loads. (3) Later, for the four busiest pages (leads, lead, tasks, call center), load the first screen of data on the server and stream it.
- Where: `src/components/layout/dashboard-layout.tsx:108-116`, `src/providers/auth-provider.tsx:54-64`, `page.tsx`, `loading.tsx`

**FE-05** · release D · Medium · effort S · known before: no · tested

Links download pages nobody asked for: Settings home fetches 252 script files (2.8 MB) and makes 154 extra requests

- Fix: `prefetch={false}` on row links in tables, on the Settings home list and on the settings side menu; keep prefetch for the dozen main menu links only (or prefetch on hover: `prefetch={false}` plus `router.prefetch` in `onMouseEnter`). Add the rule to DESIGN_SYSTEM §8.
- Where: `src/app/dashboard/settings/page.tsx:34,48`, `src/app/dashboard/settings/components/sidebar-nav.tsx:84,123`, `src/components/layout/NavigationDrawer.tsx:67`, `src/app/dashboard/leads/columns.tsx:112,143`

**FE-06** · release D · Medium · effort L · known before: no · tested

No shared data cache: Back loads everything again, and any save throws away the few lists that are kept

- Fix: one query cache for the whole app (TanStack Query or SWR; Next.js documents both for exactly this case), introduced under `apiFetch` users step by step: (1) the setup lists first (users, teams, statuses, types, fields, layouts, lists) with a five-minute life and a named key each; (2) drop a key only when a change to *that* thing is sent (a lead save must not drop activity types); `dropSharedLists()` on every change goes away; (3) lists and records with "show what we have, refresh behind it", so Back is instant; (4) the live stream's `record_invalidated` events mark the matching keys stale. Keep the per-person rule of `session-cache-registry.ts`.
- Where: `src/lib/api.ts:27-51`, `src/lib/shared-list-store.ts:12`, `src/lib/views-metadata-cache.ts:7`, `lead-statuses-store.ts`

**FE-07** · release D · Medium · effort S · known before: no · tested

The unread-WhatsApp count is asked on every page and every time the tab is looked at, and takes about half a second for an admin

- Fix: (1) drop the refresh on tab focus while the live stream is open (keep it after a reconnect, which `REALTIME_RESYNC_EVENT` already covers); (2) carry the count in the start-up answer (FE-03); (3) share the number between tabs with the `BroadcastChannel` that notifications already use; (4) the query itself is for the database part (04-database.md, WhatsApp harness).
- Where: `src/components/whatsapp/chat-provider.tsx:40-45`, `src/components/whatsapp/use-chat-signal.ts:16-19`

**FE-09** · release D · Medium · effort S · known before: no · tested

Tab counts are fetched as one list call per tab: 6 on Tasks, 4 on Opportunities

- Fix: `GET /api/tasks/counts` and `GET /api/opportunities/counts` that return all tab numbers from one grouped query. Tasks: 18 calls become 13; Opportunities: 20 become 17.
- Where: `src/app/dashboard/tasks/page.tsx:232-247`, `src/app/dashboard/opportunities/page.tsx:209-218`

**FE-10** · release D · Medium · effort M · known before: no · tested

Public pages carry the whole app frame: a lead form is 264 KB of compressed script, an unsubscribe page 216 KB

- Fix: move the CRM providers out of the root layout into the layouts that need them (`dashboard`, `platform-admin`, the sign-in group); give public routes a small layout of their own (toasts and dialogs only), as `agency` already has; do not call `/api/auth/me` there. Expected: up to 75 KB compressed less on every public page (how much depends on what the small layout keeps) and two requests fewer per view.
- Where: `src/app/layout.tsx:34`, `src/providers/app-providers.tsx:27-48`, `src/providers/auth-provider.tsx:54-64`, `src/instrumentation-client.ts`

**FE-21** · release D · Medium · effort M · known before: no · tested

The opportunity board asks for up to 500 opportunities in one request and draws them all

- Fix: load each column's first 25 to 50 cards with its total, and more on scroll; ask only for the fields a card shows (name, amount, owner, stage, close date); say so when a column is cut.
- Where: `src/app/dashboard/opportunities/page.tsx:184-189`

**FE-11** · release D · Low · effort S · known before: no · tested

A validation library is in every dashboard page because of one small helper: 28 KB compressed on 146 routes

- Fix: move `effectiveTenantFeatures`, `TENANT_FEATURE_LABELS` and `MODULE_FEATURE_KEYS` into their own file without zod; `tenant-provisioning.ts` imports them from there. Check with the build that chunk 11556 leaves the dashboard layout. Gain: 97 KB of script (28 KB compressed) on every page that has no form of its own.
- Where: `src/components/auth/feature-gate.tsx:4`, `src/lib/tenant-provisioning.ts:16`, `src/lib/report-catalog.ts:6`

**FE-12** · release D · Low · effort S · known before: no · tested

Charts load on the reports library and on two settings pages that draw none; the sign-in page loads an animation library for one fade

- Fix: load `report-chart.tsx` with `next/dynamic` (a placeholder of the chart's height, per DESIGN_SYSTEM §8) so recharts arrives only where a chart is drawn; replace the four `motion.div` fades on the signed-out pages with the CSS animation classes already in `globals.css` (`tw-animate-css`).
- Where: `src/app/dashboard/reports/page.tsx`, `_components/report-sections.tsx`, `metrics-section.tsx`, `src/components/reports/report-chart.tsx`

**FE-13** · release D · Low · effort S · known before: no · tested

The page jumps while loading on Tasks (0.25 to 0.40) and on the Targets report (0.35)

- Fix: reserve the space of the counts row and the summary line from the first paint; same for the tiles of the Targets report.
- Where: `src/app/dashboard/tasks/page.tsx:465,493`

**FE-14** · release D · Low · effort S · known before: no · tested

API answers mostly carry no cache instruction; page HTML says "shared caches may keep this for a year"

- Fix: one rule in `next.config.ts`: `Cache-Control: private, no-store` for `/api/:path*` unless the route sets its own; `Cache-Control: private, no-cache` for HTML under `/dashboard` and `/platform-admin`. Static files are already right (one year, immutable, hashed names).
- Where: `next.config.ts`

**FE-15** · release D · Low · effort S · known before: no · read

Nobody measures speed as people experience it

- Fix: `useReportWebVitals` in the dashboard layout, sent with `sendBeacon` to a small endpoint that logs page, LCP, INP, CLS and the count of API calls (no personal data); and a CI check that fails when a route's first-load script or a page's request count grows past a set budget (the audit's own scripts do both).
- Where: `src/instrumentation-client.ts`, `src/lib/client-error-reporting.ts`

**FE-16** · release D · Low · effort S · known before: no · suspected

An answer that arrives late can overwrite a newer one on some record pages

- Fix: comes for free with the query cache of FE-06 (answers are stored under their key). Until then, the `wanted` pattern of DESIGN_SYSTEM §8 on record pages keyed by an id.
- Where: `src/app/dashboard/cases/[id]/page.tsx:74-100`, `src/app/dashboard/voice-bots/[id]/page.tsx`, `src/components/reports/drilldown-dialog.tsx`, `src/components/payouts/partner-payouts.tsx`

**FE-17** · release D · Low · effort S · known before: no · read

The sign-in context makes 140 files' components draw again on every navigation

- Fix: `useMemo` for the three context values; read the path in a small child component for the change-password redirect instead of in the provider.
- Where: `src/providers/auth-provider.tsx:28`, `notification-provider.tsx:223`, `active-call-provider.tsx:66`

**FE-18** · release D · Low · effort S · known before: no · read

Packages and settings that are no longer used

- Fix: remove the four packages and their `@types`, the `transpilePackages` block and the stale comment.
- Where: `package.json`, `next.config.ts:76-83`

**FE-19** · release D · Low · effort S · known before: no · read

Recent-record names stay in the browser after a session ends by itself

- Fix: also clear the recent list and drafts when the wrapper handles a 401.
- Where: `src/lib/storage.ts:55-70`, `src/lib/api.ts:117-126`

**FE-20** · release D · Info · effort S · known before: no · tested

Observations without a fix of their own

- Fix: none beyond the three timers

## Code quality

**CQ-02** · release A · Medium · effort M · known before: no · read

There is no one definition of "a live lead": 218 statements read `Lead`, each with its own conditions

- Fix: one exported SQL fragment per table for "live" (for `Lead`: not deleted and not merged; for `User`: active and not deleted, as `capture/sql.ts:2` already has for its own use), used by every query that finds a record by something other than its id; fix the three INT-07 look-ups and the ones above with it; add a test that fails when a new statement on `"Lead"` filters by phone or email without the fragment. Longer term a database view `LiveLead` removes the need to remember.
- Where: `dedupe-postgres.ts:687`

**CQ-09** · release E · Medium · effort M · known before: partly · read

A few functions and files carry too much: the automation step runner is one function of 804 lines and 392 branches

- Fix: split `executeAutomationAction` into one function per step type behind a table (`{ send_email: runSendEmail, … }`), moving each `if (type === …)` block as it is, with the existing automation smokes as the safety net; do it at the same time as the BE-101 change, not before. Do the same for `serverError` through CQ-05. Leave the large screens alone unless they are being changed; `StepSettingsDialog` should follow the same per-step split when the server side is done.

**CQ-05** · release B · Low · effort S · known before: no · read

Errors are plain messages compared as text: 812 codes, 1,800 comparisons, about 250 codes that nothing answers

- Fix: one small class, for example `UserError(code, message, status = 400)`, answered by `serverError` in one branch; new code throws it instead of a bare code; the 94 input-problem codes are converted where they are thrown (the message is written once, next to the rule). No mass change of the 1,800 comparisons: they disappear route by route as CQ-06 is applied.
- Where: `src/lib/server/http.ts:228`

**CQ-06** · release B · Low · effort S · known before: yes · read

Route handlers repeat the same frame 1,254 times; 17 wrappers and 27 error helpers exist, one per module

- Fix: one `route()` function in `src/lib/server/http.ts` (guard, optional schema, body size limit, module, handler, name for the failure message) that the 17 module wrappers call instead of repeating its body; put the body limit, no-store, request timing and idempotency key there once. New routes use it. Convert old handlers only in the 441 "pure frame" cases and only by a script that is checked by the type check and the route tests (`tests/admin-only-routes.test.ts`, `api-public-page-401.test.ts`); leave handlers with their own codes until their module is touched.
- Where: `booking/http.ts`, `whatsapp/http.ts`

**CQ-07** · release D · Low · effort M · known before: no · read

Lead and opportunity screens are near copies that are changed together in every commit

- Fix: one `RecordPage` component that takes the record type and the few real differences as props (the detail-shell components are already shared; what is copied is the data loading, the tab state and the header actions). Do it together with the FE-01 fix, since that rewrites the loading anyway. The dialogs: when next touched.
- Where: `src/app/dashboard/leads/[id]/page.tsx`, `…/opportunities/[id]/page.tsx`, `leads/page.tsx`, `opportunities/page.tsx`

**CQ-08** · release M · Low · effort S · known before: partly · read

Small helpers are written again in each file: 1,021 function names are defined in two or more files

- Fix: the first four rows are small and worth doing now (about 130 lines removed, access rules in one place). The rest: when the file is touched. Do not start a general "utils" clean-up.

**CQ-10** · release M · Low · effort M · known before: no · read

Type checking is strict in name: 4,959 `any`, 756 `user as any`, 528 `as never`, nearly half of all query results untyped

- Fix: several steps; they are in the audit part's own file (private audit folder).
- Where: `tsconfig.json`, `eslint.config.mjs`, `crm.ts`, `inbuilt-reports.ts`

**CQ-11** · release M · Low · effort S · known before: partly · read

Where the code lives follows two patterns, and the "repository" and "server" folders import each other in a 73-file circle

- Fix: write the rule down in `docs/crm/CRM.md` and keep to it for new code: "a module is a folder under `src/lib/server/<module>` with its SQL; `src/lib/repositories` is frozen (no new files); files both server and browser need live in `src/lib/<module>`, never in `src/components`". Move the five files that server code imports out of `src/components` into `src/lib` (pure moves). Add two `no-restricted-imports` rules like the existing MCP one: `src/lib/server/**` and `src/lib/repositories/**` may not import `@/components/*` or `@/app/*`; `src/app/api/**` may not import `@/lib/db/*`. Breaking the 73-file circle is not worth a project of its own.
- Where: `src/lib/server/crm.ts`, `src/lib/repositories/*-postgres.ts`, `src/lib/server/<module>/*.ts`, `crm.ts`

**CQ-12** · release M · Low · effort S · known before: partly · read

Dead code: 20 files, 70 exports, 22 tables, a few routes; small, and safe to delete

- Fix: delete the 20 files and the 3 index files, the 70 exports and the test mock; drop the 22 tables in one migration after a production check that they are empty (`select count(*)`); decide on the two write-only tables; remove the five routes after one release with a log line that shows nobody calls them.
- Where: `src/components/admin/create-tenant-dialog.tsx`, `src/app/platform-admin/tenants/create-tenant-dialog.tsx`, `components/admin/features-dialog.tsx`, `components/bulk-actions/bulk-add-tags-dialog.tsx`

**CQ-13** · release M · Low · effort M · known before: no · read

The scripts folder: 295 check scripts, a fifth of their code copied, and the copied safety check has drifted

- Fix: `scripts/lib/disposable-db.ts` with the one `assertTarget`, `buildTree`, `migrate`, `withClient`, `createRuntimeLogin`; new scripts use it, old ones are moved when they next fail. One index (a table in `docs/` or a `scripts/README.md`) that says for each smoke: what it proves and whether CI runs it; delete the ones nobody can say that about.
- Where: `*-smoke.ts`, `ui-*-smoke.cjs`, `*-check.ts`, `*-e2e.ts`

**CQ-14** · release M · Low · effort S · known before: no · read

Settings and limits are scattered: 178 environment reads in 92 files, limits and page sizes written inline

- Fix: `src/lib/server/config.ts`: every environment value read and parsed once, typed, exported (`config.enforceTenantRls`), built on `settings-check.ts`; an ESLint `no-restricted-properties` rule for `process.env` outside it and `src/lib/db/pool.ts`. `src/lib/limits.ts` with the named rate limits and page ceilings (move the definitions, keep the numbers). A `ModuleKey` union type for the module functions' parameter (one line; the compiler then checks all 200 call sites).
- Where: `src/lib/server/settings-check.ts`

**CQ-15** · release M · Low · effort S · known before: no · read

Tests that read source text will resist every refactor suggested here without protecting behaviour

- Fix: before a refactor of an area, list its text-reading tests (`grep -l readFileSync tests`) and replace each with a test of behaviour or delete it. Keep the kind that guards a rule across the codebase ("no `insert into "AuditLog"` outside the writer"): that is what text tests are good for.
- Where: `tests/call-campaign-link.test.ts:12-15`, `call-script-panel.tsx`

**CQ-16** · release K · Low · effort S · known before: partly · read

The Python services: no lint or type settings, the scoring service has no tests

- Fix: a `pyproject.toml` with ruff (lint and format) and a CI step for both; before model scoring is enabled: tests for `features.py` and `model.py`, logging, a full pin file.
- Where: `ci.yml:310-331`, `config.py`

**CQ-17** · release L · Low · effort S · known before: partly · read

History is 117 commits by one person; 28 of them touch 100 files or more, so a fault cannot be traced to a change

- Fix: one commit per feature or fix (the working method already builds them in separate steps; commit at each step instead of at the end), named after the BACKLOG item; keep "fixes found while working" in their own commits. An automated reviewer on each commit is a cheap stand-in for the missing second reader.

**CQ-18** · release M · Info · effort S · known before: no · read

Lint passes because the rules that would speak are off (information)

- Fix: see CQ-10 (3) and (4); switch `exhaustive-deps` to "warn" and look at the count before deciding.
- Where: `eslint.config.mjs`

**CQ-19** · release M · Info · effort – · known before: no · read

Naming and small inconsistencies (information)

- Fix: none now; a formatter setting for line length (`prettier` is not installed; adding it would reformat everything in one commit, so only do it together with a decision to keep it).
- Where: `marketing-communications.ts`, `components/automation/EnrollRecordsDialog.tsx`, `http.ts`, `stage-errors.ts`

## UI, usability and accessibility

**UI-01** · release F · High · effort M · known before: partly · tested

Thirteen of 25 windows throw away what was typed on Escape or a click outside

- Fix: put `useEditorDismissGuard(dirty, saving)` or `<UnsavedGuard dirty pending />` in every window with a text box; better, make `StandardDialog` guard by itself whenever a text box inside it has changed, so a new window cannot forget. Add a test like `tests/table-auto-page-exceptions.test.ts` that fails when a file has `StandardDialog` plus an input and no guard.
- Where: `src/hooks/use-editor-dismiss-guard.ts`, `src/app/dashboard/cases/page.tsx`, `src/components/internal-tickets/ticket-chat.tsx`, `src/app/dashboard/lists/page.tsx`

**UI-02** · release F · High · effort M · known before: no · tested

When the session ends, the next Save throws the person out and the typed text is lost; no warning before, no message after

- Fix: on a 401 from a save, keep the page and show a "Sign in again" window over it, then repeat the request; or at least store the open window's boxes (the draft store that Create lead already uses) and put them back after sign-in. Show "You were signed out after a while without activity. Sign in to carry on." when `expired=true`. Warn two minutes before the idle limit with "Stay signed in".
- Where: `src/lib/api.ts:116-127`, `src/app/login/page.tsx:42-44`, `src/lib/server/sessions.ts:126-127`

**UI-03** · release F · Medium · effort M · known before: no · tested

The first-call offer cannot be pressed while any window is open

- Fix: draw the offer inside the top layer that windows use (a Radix portal above the dialog, exempt from the "outside" handling), or show a one-line strip inside the open window ("New lead to call · 0:48 · Accept · Not now").
- Where: `src/components/first-call/offer-window.tsx`, `src/providers/first-call-gate.tsx`

**UI-04** · release F · Medium · effort M · known before: no · tested

The offer window is the last thing in the tab order, covers the page's main buttons, and can only be put away by declining

- Fix: a keyboard shortcut announced in the window ("Press A to accept"), registered through `src/lib/keyboard-shortcuts.tsx`; put the `<aside>` first in the DOM after the skip link; add a "smaller" state (a thin bar with name, clock and Accept) so the page's buttons are free without declining.
- Where: `src/components/first-call/offer-window.tsx`

**UI-05** · release F · Medium · effort S · known before: no · tested

A wrong password is answered with "Your session has expired. Please log in again."

- Fix: on the sign-in page show "The email or password isn't right. Try again" (plus "Forgot password?" when reset mail is on) for a 401 from `/auth/login`; keep the session text for `expired=true` only.
- Where: `src/lib/error-utils.ts:66,82`, `src/app/login/page.tsx:105-123`

**UI-06** · release F · Medium · effort S · known before: no · tested

After a first call, the Disposition window does not say whose call it is, and opens over whatever page is on screen

- Fix: put the person in the title ("Call with <name>: how did it go?") everywhere this window is used; when it opens for a record other than the one on screen, say so in one line.
- Where: `src/components/telephony/log-call-outcome-dialog.tsx:191-192`, `src/components/first-call/offer-window.tsx`

**UI-08** · release F · Medium · effort S · known before: no · tested

A new public form shows the CRM's own field names to visitors and accepts an empty submission

- Fix: give each CRM field a visitor-facing default label ("Your name", "Your message"); make name and one of phone or email required by default; at Publish, list "No question is required" and "A label still has its default text" the way the portal's Check does; set the page title to the form's name.
- Where: `src/components/forms/form-editor.tsx`, `src/app/f/[slug]/page.tsx`

**UI-09** · release F · Medium · effort M · known before: no · tested

The automation builder publishes a step with nothing in it, and speaks in builder words

- Fix: at Publish, list steps that still need something and block, as the portal builder does; mark such a step on the canvas; say "Version 1 is published. Switch it on to start"; rename to Step / Copy step / Delete step / Limits / "Stop when"; open a new step's settings at once; cap the automatic zoom at 100%.
- Where: `src/app/dashboard/automations-v2/[id]/page.tsx:169`, `use-automation-builder.tsx:469`, `step-settings-dialog.tsx:1062`, `src/components/automation/expressive-node.tsx:154-169`

**UI-10** · release F · Medium · effort S · known before: yes · tested

The floating chat button covers Send and Save on the new conversation pages, and other controls

- Fix: hide the button on `ConversationPage` screens, builders and the WhatsApp inbox (its count is already in the menu), or dock it into the top bar below 768 px; the "leave room at the end of the page" approach cannot work for screens that are exactly one screen tall.
- Where: `src/components/whatsapp/chat-provider.tsx`

**UI-11** · release F · Medium · effort S · known before: no · tested

The Super Admin area never shows who is signed in and has no sign-out; it goes by three names

- Fix: the account block of the main app (name, email, Sign out) at the foot of the side bar and in the phone top bar; one name, "Super Admin", in all four places; show "Off for every workspace" in the pick list.
- Where: `src/app/platform-admin/layout.tsx:28-29`

**UI-12** · release F · Medium · effort S · known before: no · tested

Page titles: sign-in, forgot password, the public form and the reply-to page are all called "Unnatify"

- Fix: "Sign in · Unnatify", "Forgot password · Unnatify", "<form name> · <workspace>"; record names in the five generic titles; a plain description ("Admissions and sales CRM").
- Where: `src/app/layout.tsx:10-11`, `src/app/f/[slug]/page.tsx`

**UI-13** · release F · Medium · effort S · known before: no · tested

On a 1366 px laptop the default Leads table does not fit, and the Internal tickets table does not fit even at 1440

- Fix: Leads: narrow Name and Last activity, or hide Score by default under 1400 px, and find what makes the phone cell overflow. Tickets: Ticket 260 px, Solve by 120 px, Category beside Status; default columns must fit 1366 − 224 px.
- Where: `src/app/dashboard/leads/page.tsx`, `src/app/dashboard/internal-tickets/page.tsx`

**UI-14** · release F · Medium · effort S · known before: no · tested

The count inside list quick-filter chips fails contrast in both themes

- Fix: drop `opacity-80`; use `text-muted-foreground` in the plain chips and the chip's own colour in the chosen one.
- Where: `src/components/common/list-toolbar.tsx:62`

**UI-15** · release F · Low · effort M · known before: no · tested

Main buttons that stay grey without saying why, against windows that explain on press

- Fix: one rule in the design system: the main button is always pressable and the window shows what is missing next to the box (as `FormField` + `ErrorSummary` do); or a one-line reason under a disabled button.

**UI-16** · release F · Low · effort M · known before: no · tested

Two different bars for "rows ticked", with different buttons and names

- Fix: move Leads, Opportunities and Tasks to `SelectionBar` + `BulkWindow`; keep Delete inside More.
- Where: `src/components/bulk-actions/bulk-toolbar.tsx`, `src/components/common/selection-bar.tsx`

**UI-17** · release F · Low · effort S · known before: no · tested

Cases and internal tickets are both "conversation" pages but name and order the same things differently

- Fix: one pair of names ("Reply" and "Team note"), reply first on both; "Deadline running / paused"; `ListToolbar` with a Filters button on cases.
- Where: `src/components/cases/case-conversation.tsx:89,118`, `src/components/internal-tickets/ticket-composer.tsx:85-91`, `src/app/dashboard/cases/[id]/page.tsx:110,280`

**UI-18** · release F · Low · effort L · known before: partly · read

The same action has five verbs, and 188 error messages say "Failed to …"

- Fix: a word list in `DESIGN_SYSTEM.md` §10 (Add / Create, Sign in / Sign out, one spelling, lead against student) and one pass with `terms.py` as the checker; replace "Failed to X" with "X didn't work. Try again" plus the server's own sentence when there is one.

**UI-19** · release F · Low · effort S · known before: no · tested

Rough wording and cut text in the first-call and booking screens

- Fix: widen the time boxes to `w-32`; "Why" values "New lead", "Came in again", "Missed call"; "Lead"; "Check by code", "Welcome text", "A time slot every", "At most … bookings a day per person"; "Calls start again at 9:00 am."
- Where: `src/app/dashboard/call-center/new-leads/page.tsx:91`, `src/app/dashboard/account/booking/page.tsx`, `src/lib/server/first-call/dial.ts:15`

**UI-20** · release F · Low · effort S · known before: no · tested

Form builder: builder words, a raw id as the address, "public" while off

- Fix: "Questions", "Fields from", "Preview", "Settings of this question", "Where it shows in the CRM"; a short address the admin can edit, as booking pages have; "Published. Switch the form on to take answers."
- Where: `src/components/forms/form-editor.tsx`, `src/app/dashboard/forms/[formId]/page.tsx`

**UI-21** · release F · Low · effort S · known before: no · tested

Tick boxes of 16 px and switches of 32 × 18 px on a phone

- Fix: give `Checkbox` and `Switch` a 40 px hit area below 768 px (`before:absolute before:-inset-3`), as the rule says, in the shared components.
- Where: `src/components/ui/checkbox.tsx`, `src/components/ui/switch.tsx`, `data-table.tsx`

**UI-22** · release F · Low · effort S · known before: no · tested

The ticket chat's list items have no list around them

- Fix: `<div role="log" aria-label="Messages"><ol>…</ol></div>`.
- Where: `src/components/internal-tickets/ticket-chat.tsx:82`, `src/components/conversation/message.tsx:36,56,62`

**UI-23** · release F · Low · effort S · known before: no · tested

Small keyboard and screen-reader gaps in windows and lists

- Fix: `onOpenAutoFocus` to the first box when the window has one; focus the first wrong box (or an `ErrorSummary` with `role="alert"`) after a failed save; `aria-required`; the record's name in the tick box's label; return focus to the opener after a successful save too.
- Where: `src/components/common/standard-dialog.tsx`, `src/components/ui/data-table.tsx:306,557`

**UI-24** · release F · Low · effort S · known before: no · tested

In Settings, nine of the 25 main-menu icons are below the fold on a laptop, the current one among them

- Fix: keep Settings fixed at the foot of the strip, and group or shorten the strip (one icon per menu group that opens a fly-out).

**UI-25** · release F · Low · effort S · known before: no · tested

People without rights: two silent redirects and two different "switched off" messages

- Fix: `ErrorState kind="permission"` on the settings redirect; one `ModuleGate` text for both modules, and for an admin name who can switch it on.
- Where: `src/app/dashboard/internal-tickets/page.tsx:138`, `src/components/common/module-gate.tsx:21`

**UI-26** · release F · Low · effort S · known before: no · tested

On a phone, a manager's New leads tabs hide under the team pick list

- Fix: put the pick list on its own line below 640 px.
- Where: `src/app/dashboard/call-center/new-leads/page.tsx`

**UI-27** · release F · Low · effort S · known before: no · tested

My account › Booking page is seven sections stacked in one long page

- Fix: `SettingsSections`: Page · Times · Checks and reminders · Days off.
- Where: `src/app/dashboard/account/booking/page.tsx`

**UI-28** · release F · Low · effort S · known before: no · tested

Phone numbers and times are written three ways

- Fix: `PhoneText` in the WhatsApp log and settings; the workspace time format on public pages; city names for zones ("India (Kolkata)"); give the name the width.
- Where: `src/components/whatsapp/log/log-page.tsx:152,167`, `log-detail.tsx:67,72`

**UI-29** · release F · Low · effort S · known before: no · read

Real company names in demo data and in one settings text

- Fix: "Education portal A / B"; "for example your old CRM".
- Where: `scripts/demo/data.ts:40-41`, `src/app/dashboard/settings/integrations/section-external-push.tsx:39`

**UI-30** · release F · Low · effort S · known before: no · read

The banner shown while support acts as a user

- Fix: "You are acting as <name> in <workspace>. Everything you do is recorded." and "Stop acting as them", with the `status-warning` tokens the banner already uses.
- Where: `src/components/layout/impersonation-banner.tsx`

**UI-31** · release F · Low · effort S · known before: no · read

The few hard-coded colours left

- Fix: chart colours from the `--chart-*` tokens; a `--star` token.
- Where: `src/components/opportunities/opportunity-stage-analytics.tsx`, `src/components/dashboard/analytics-dashboard.tsx`, `src/components/communications/campaigns/campaign-overview.tsx`, `src/app/dashboard/settings/rewards/gamification/page.tsx`

**UI-32** · release F · Info · effort S · known before: no · tested

Smaller things seen on the way

- Fix: as each line says

## Correct results

**INT-07** · release A · High · effort S · known before: no · tested

After two leads with the same phone are merged, the kept lead is no longer found by that phone

- Fix: add `and "mergedIntoId" is null` to the three queries (the index `Lead_dup_phone_idx` still serves them: the extra condition is checked on the one or two rows it finds). Add a test that merges two leads with one phone and then looks the number up on each path. One-time check on production for calls logged with no lead whose number belongs to a merged pair: `select count(*) from "TelephonyCallLog" c where c."leadId" is null and exists (select 1 from "Lead" l where l."tenantId" = c."tenantId" and l."mergedIntoId" is not null and regexp_replace(l.phone, '[^0-9]', '', 'g') = regexp_replace(c."fromNumber", '[^0-9]', '', 'g'))`.
- Where: `src/lib/server/telephony-lead-match.ts:14-18`, `plivo.ts:269`, `telephony-call-updates.ts:236`, `src/lib/server/whatsapp/store.ts:32-42`

**INT-08** · release C · High · effort M · known before: no · tested

A merge is about forty separate statements with no transaction; one failure leaves it half done and marked "merged"

- Fix: run the whole merge in one transaction: lock both records (`for update`, lowest id first), set the match to `MERGED` inside it, mark the other record merged **before** updating the kept one (the duplicate rule then no longer sees it), write only the fields that take the other record's value, and write the merge record before the commit.
- Where: `src/lib/repositories/dedupe-postgres.ts:622-722`

**INT-17** · release A · High · effort S · known before: no · tested

A date typed day-first, the way the CRM itself shows and exports dates, is read month-first

- Fix: one date reader for typed dates, used by `toStoredValue` and `parseInWorkspaceZone`: accept `YYYY-MM-DD`, then the workspace's own date format (day first for `dd/MM/yyyy`), then month names; refuse everything else with the row's reason ("Write dates as 2027-01-05 or 05/01/2027"). Never fall through to `new Date(text)`. In the import preview show the first few dates as they will be read. One-time check on production: values of Date-type fields (not date-and-time fields) whose time is not midnight UTC are suspects: `select count(*) from "CustomFieldValue" v join "FieldDefinition" f on f.id = v."fieldDefinitionId" where f.type = 'DATE' and (v."valueDate" at time zone 'UTC')::time <> '00:00'`; on a server set to UTC the swapped ones are at midnight too, so the import row reports of files with day-first dates are the surer list.
- Where: `src/lib/repositories/custom-field-values-postgres.ts:72-81`, `src/lib/server/date-format.ts:103-118`, `crm.ts:1872-1873`, `src/lib/server/crm.ts:1856-1868`

**INT-01** · release C · Medium · effort M · known before: partly · tested

A payout that is approved before its cycle ends never includes commission earned later in that cycle

- Fix: do not let a cycle be computed or approved before its end date (or close the cycle on approval: set its end to "now" and start the next one there). Store on each ledger row the payout it was paid in (`payoutId`, set when the payout is approved, with a unique partial index), and compute a payout from "rows of this partner not yet in a payout and created before the cycle's end" instead of from the date window alone. A nightly check: sum of ledger rows = sum of payouts + rows not yet paid, per partner.
- Where: `src/lib/server/payouts.ts:200-219`

**INT-02** · release C · Medium · effort S · known before: partly · tested

Nothing stops two payout cycles from covering the same days; the same commission is then paid twice

- Fix: an exclusion constraint on `PayoutCycle` (`tenantId` with `tstzrange(startDate, endDate)`, no overlap), a workspace advisory lock in `generateNextPayoutCycle`, refuse a new cycle while the newest one has not ended, and the `payoutId` on ledger rows from INT-01 (a row can then be paid once only, whatever the cycles).
- Where: `src/lib/server/payouts.ts:238-271`

**INT-03** · release C · Medium · effort S · known before: no · tested

Payout adjustments are added by read-then-write without a lock or a transaction

- Fix: run it in one transaction with the payout row locked (`for update`, as `transitionPayoutStatus` already does), and write `"totalCommissionAmount" = "totalCommissionAmount" + $1` in SQL.
- Where: `src/lib/server/payouts.ts:716-794`

**INT-09** · release C · Medium · effort S · known before: no · tested

"Unmerge" puts the kept record back to how it was before the merge and destroys every edit made since

- Fix: on unmerge restore only the fields the merge itself changed **and** whose value is still the one the merge wrote (compare with `fieldChoices`); list the rest for the person as "changed since, kept". One transaction.
- Where: `src/lib/repositories/dedupe-postgres.ts:752-764`

**INT-12** · release C · Medium · effort S · known before: no · tested

Points: the daily limit and the "same event" rule are not safe against events at the same moment, and the day is the UTC day

- Fix: take the per-person lock that redemptions already use (`redeem:<tenant>:<user>`) at the start of an award, inside the award's transaction; add a unique index for "one award per rule, event and person" (`tenantId, userId, gamificationRuleId, sourceEntityType, sourceEntityId, triggerEvent` where the entry is `EARNED`, if repeats after the window must stay possible: include the window's start) and insert with `on conflict do nothing`; start the day with the workspace's time zone (`getTenantTodayRange`); status change and refund in one transaction; a request key on redemptions.
- Where: `src/lib/server/gamification.ts:429-483`

**INT-16** · release C · Medium · effort S · known before: partly · tested

A points step inside an automation's transaction takes a second connection; as many at once as the pool is large stop the whole process for 10 seconds

- Fix: pass the transaction client to every read inside these functions (all four accept or can accept a `client`), or read settings and rules before the transaction starts. A lint or test: no call without `client` inside a function that received one (the code base already has `tests/no-bare-fetch` as a model). The general cure is BE-101's (run automations in the worker, a few at a time).
- Where: `src/lib/server/gamification.ts:389-423`, `src/lib/db/pool.ts:31-33`, `commission.ts:292`

**INT-04** · release C · Low · effort S · known before: no · tested

Payout sums are added in floating point and stored as they come out

- Fix: sum in SQL (`sum(case … end)` on the `numeric` column, grouped by partner), give the money columns a scale (`numeric(14,2)`), and round a percentage commission once, in one place.
- Where: `src/lib/server/payouts.ts:305-317`, `commission.ts:196-204`

**INT-05** · release C · Low · effort S · known before: no · tested

A "monthly" payout cycle that starts on the 29th to 31st (UTC) jumps into the following month

- Fix: compute cycle borders as calendar days in the workspace's time zone (start of day, clamp to the month's last day), and either use the anchor day or remove the setting.
- Where: `src/lib/server/payouts.ts:206-211`

**INT-06** · release C · Low · effort S · known before: no · read

A partner invoice is made in separate steps; a failure leaves a payout that cannot be invoiced or paid

- Fix: take the next number with one statement (`update … set counter = counter + 1 returning`) inside the transaction that inserts the invoice and updates the payout; draw and store the PDF before the commit or as a retryable step after it (the invoice row can exist without a file; the download can draw it on demand).
- Where: `src/lib/server/partner-invoices.ts:132-161`

**INT-10** · release C · Low · effort S · known before: no · read

Two callbacks for one call that arrive together both act on the state from before either

- Fix: make the status change itself the claim: `update … set status = $1 … where id = $2 and (status not in (<final>) or $1 in (<final>)) returning (old status)`, or lock the row (`for update`) in a short transaction; run the outcome steps only when that statement moved the call into a final status.
- Where: `src/lib/server/telephony-webhook.ts:367-386`

**INT-11** · release C · Low · effort M · known before: no · read

Portals use India time everywhere; the workspace's own time zone setting is ignored there

- Fix: pass the workspace time zone into `src/lib/portals/interviews.ts` and the SQL above (the helpers exist: `getTenantTimeZone`, `zonedWallClockToUTC`, `dayIn`), as bookings already do; show an applicant in another zone the time in their own zone beside the campus time.
- Where: `src/lib/portals/interviews.ts:4-10`, `src/lib/portals/forms.ts:137`, `src/lib/server/portals/interviews.ts:37`, `packs/education.ts:14,88`

**INT-13** · release C · Low · effort S · known before: no · read

"Only one default" is kept by two separate statements and no database rule

- Fix: a partial unique index per table (`… where "isDefault"`, per workspace and, where it applies, per record type), and one statement or one transaction for the switch.
- Where: `src/lib/repositories/cases-postgres.ts:745`, `src/lib/server/communications.ts:443`, `src/lib/server/admin-modules.ts:357`, `src/lib/repositories/dashboard-tabs-postgres.ts:87`

**INT-14** · release B · Low · effort S · known before: partly · tested

The lead write path accepts anything: no lengths, no type checks, no email check

- Fix: one validation step in `createLeadForTenant`/`updateLeadForTenant` (so that the API, imports, forms and connected apps all pass it): trim; name 1 to 200 visible characters, text only; strip control and invisible direction characters; email trimmed and checked as one address; company and source at most a few hundred characters; a 400 with the field name. Database checks on the lengths as the backstop.
- Where: `src/app/api/leads/route.ts:41-57`, `src/lib/repositories/leads-postgres.ts:604-690`

**INT-15** · release C · Low · effort S · known before: no · tested

Small differences found while comparing numbers

- Fix: group and filter sources by the same normalised key everywhere (or store the picked source's canonical spelling on write); refuse an unknown operator with a 400 on every list route (the strict mode exists: `strictFilters`); add up money in SQL or round sums to 2 places before they leave the server.

**INT-18** · release C · Low · effort S · known before: no · tested

Workspace settings: two writers put back the whole settings object, and the settings form sends every field

- Fix: write only the part that changed, in SQL (`"featureFlags" || jsonb_build_object('generalSettings', coalesce("featureFlags"->'generalSettings', '{}') || $1)`), keep fields that were not sent, and send only changed fields from the page (as the record pages already do).
- Where: `src/lib/repositories/admin-modules-postgres.ts:354-397`, `onboarding-readiness-postgres.ts:103-123`, `src/app/dashboard/settings/workspace/page.tsx:76-79`, `record-layout.ts:37`

**INT-19** · release C · Low · effort M · known before: partly · read

A second press or a repeated delivery: what is protected and what is not

- Fix: one mechanism for the browser (BE-116: `apiFetch` adds a key per press, the shared create paths honour it through `RequestIdempotencyKey`), applied first to click-to-call and the message composers; for click-to-call also a short server rule ("this person placed a call to this record less than 10 seconds ago").

**INT-20** · release C · Low · effort S · known before: no · read

Lists are ordered by creation time alone, so pages can repeat or skip rows that share a time

- Fix: end every list order with the primary key (`…, id`).
- Where: `src/lib/repositories/leads-postgres.ts:413-417`

**INT-21** · release C · Low · effort S · known before: partly · read

An import that is interrupted repeats up to 24 rows, and those rows are missing from its report

- Fix: write the resume point in the same transaction as each row (or each small batch), or give each row a key (`import:<job>:<row>`) through the existing `RequestIdempotencyKey` path so that a repeated row returns the first result; give the worker a stop period long enough to reach a checkpoint (BACKLOG "BE-22").
- Where: `src/lib/server/crm.ts:2293-2302`, `deploy/vps/docker-compose.yml`

## Website

**WEB-09** · release N · Medium · effort M · known before: yes · read

Every page is built again for every visitor: no static pages, no cache, half a CPU

- Fix: several steps; they are in the audit part's own file (private audit folder).
- Where: `next.config.ts:57-64`, `src/lib/catalog-snapshot-server.ts:32-44`, `site-session.ts`, `guides-server.ts`

**WEB-10** · release N · Medium · effort M · known before: no · tested

The whole catalogue is sent inside the HTML of almost every page

- Fix: give the dialog and tray a slim list (id, slug, names, university, fee, fee-category labels: about 5 KB), or load the list once from a cached `/api/catalog-lite` when the dialog first opens; pass the full course only to the page that shows it.
- Where: `src/components/published-catalog-boundary.tsx:9-12`

**WEB-14** · release N · Medium · effort S · known before: yes · read

About 190 of the roughly 280 indexable pages are made from templates over 30 courses

- Fix: keep indexable only the specialization pages that have real content of their own (the university's own curriculum for that specialization, which the CMS already has a field for: `programDetails.specialization`); `noindex, follow` and leave out of the sitemap the rest until enriched; watch "Crawled, currently not indexed" in Search Console by folder.
- Where: `src/lib/specializations.ts:28-60,68-100`, `src/app/specializations/[slug]/page.tsx`, `src/lib/comparisons.ts`, `src/data/guide-content.ts`

**WEB-23** · release N · Medium · effort S · known before: yes · read

Today an enquiry reaches nobody unless someone opens the CMS

- Fix: finish the owner steps (CRM setting, start the worker); until then and as a safety net, a short "new enquiry" email to a team address and a daily "enquiries not yet in the CRM" count that shows whatever the sync setting is.
- Where: `deploy/vps/docker-compose.yml:348-369`, `src/lib/cms-attention.ts:38`, `src/lib/zeptomail.ts`

**WEB-24** · release N · Medium · effort M · known before: no · read

CRM delivery gives up after about two minutes, can leave rows stuck for good, and can send twice

- Fix: retry with growing gaps for 24 hours (for example 1, 5, 15, 60 minutes, then hourly); on start and each loop return `PROCESSING` rows older than 5 minutes to `QUEUED`; send `lead.id` as an idempotency key and store the CRM's record id; a "retry all failed" button; an alert when anything is FAILED or older than an hour; one shared module for the token list and default body.
- Where: `scripts/crm-sync-worker.js:142-186`, `migrations/0001_initial.sql:133`, `src/lib/crm-sync.ts:239`

**WEB-11** · release N · Low · effort S · known before: no · read

All styles for all sections, the admin and the CMS load on every page

- Fix: import `admin.css` and `cms.css` in `src/app/admin/layout.tsx`; import section sheets (`tools.css`, `compare.css`, `universities.css`, `guides.css`, `company.css`) in a layout per section (route groups); keep `globals.css` + `shell.css` global. Expected: about 45–60% less CSS on content pages.
- Where: `src/app/layout.tsx:3-14`

**WEB-12** · release N · Low · effort S · known before: partly · tested

One hero image is a 2.6 MB PNG with a `.webp` name; it is also the share image for every page of one university

- Fix: re-export as a real WebP/JPEG of 1200×700 (about 100–150 KB); use a 1200×630 JPEG for `og:image` on course and university pages (WebP is not accepted everywhere); a volume for `.next/cache/images`.
- Where: `src/app/universities/[slug]/page.tsx:194`, `src/app/courses/[slug]/page.tsx:229`, `courses/[slug]/page.tsx:66`

**WEB-13** · release N · Low · effort S · known before: no · read

Every unknown address costs a database query; a saved redirect costs a write and is not sent with its saved status

- Fix: load active redirects into memory (refresh every minute or on save) and answer from there, or move them to `redirects()`/the proxy; count hits in batches; look up the redirect table inside `courses/[slug]`, `universities/[slug]`, `blog/[slug]` before `notFound()`.
- Where: `src/app/[...slug]/page.tsx:14-46`

**WEB-15** · release N · Low · effort S · known before: no · read

`robots.txt`, the sitemap index and three sitemaps are frozen at build time with whatever site address the build saw

- Fix: pass `NEXT_PUBLIC_UNNATIVIDYA_SITE_URL` as a build argument like the other five; add to the existing `sitemap-smoke.js` a check that `robots.txt` and the index name the expected host.
- Where: `src/app/robots.ts`, `src/app/sitemap-index.xml/route.ts:3`, `src/lib/seo-config.ts:1-3`, `src/app/layout.tsx:29`

**WEB-16** · release N · Low · effort S · known before: no · read

Structured data and crawl hygiene: several small items

- Fix: as written per item; none is urgent.

**WEB-25** · release N · Low · effort S · known before: no · read

Database connections are held while the site waits for the email provider

- Fix: release the client before the outbound call and take a new one for the status update; in the newsletter route commit first, send after, and clear the token if sending fails (the OTP route already works this way logically).
- Where: `src/app/api/otp/send/route.ts:19-48`, `src/app/api/newsletter/route.ts:24-39`, `src/lib/db.ts:15-20`, `src/lib/catalog-snapshot-server.ts:34`

**WEB-26** · release N · Low · effort S · known before: no · read

Caddy waits for the website to be healthy, and the website's health is its database

- Fix: `condition: service_started` for the website (Caddy answers 502 for that host until it is up), keep `service_healthy` for `web` only.
- Where: `deploy/vps/docker-compose.yml:402-406`, `src/app/api/health/route.ts`

**WEB-27** · release N · Low · effort M · known before: yes · read

Operations gaps already recorded elsewhere, with what this audit adds

- Fix: Sentry (or a daily log digest) for the website and the worker; the website in the deploy script with tagged images; a slim runner image (bundle the five helper scripts or copy only `pg` and `dotenv`); delete the stale lockfile; make the idle worker sleep instead of exiting.

**WEB-28** · release N · Low · effort S · known before: partly · read

Accessibility: good base, three small gaps

- Fix: confirm before closing a dialog with typed data; darken the placeholder (`--uv-muted`, 4.95:1); add an axe pass over ten page types to the existing browser smoke.

**WEB-29** · release N · Low · effort M · known before: no · read

Duplicated logic that can drift

- Fix: one shared module for the CRM payload compiled for the worker (the build already compiles a few library files into `scripts/generated`); `siteUrl()` everywhere; one `withAdminTransaction(lock?)`.
- Where: `src/lib/crm-sync.ts:5-31,128-197`, `scripts/crm-sync-worker.js:13-81,95-99`, `src/lib/source-fetch.ts:5`, `scripts/weekly-source-check-core.cjs:4`

**WEB-30** · release N · Low · effort S · known before: no · read

Dead columns, dead settings and content kept twice

- Fix: drop or start using each column (UTM: use, WEB-21; phone verification: hide until built); rename the `redacted_*` columns or redact; move the design handoff out of the app folder.
- Where: `migrations/0001_initial.sql`, `src/data/catalog.ts`, `blog.ts`, `guide-content.ts`

**WEB-31** · release N · Info · effort S · known before: yes · read

Info: tests and lint

- Fix: none urgent; when a suite is next touched, format it; add the three missing cases with the fixes.

## Documents, help pages and tests

**DOC-01** · release A · High · effort M · known before: partly · read

The rebuild-on-a-new-server runbook leaves out the Communications service, and the web container cannot start from it

- Fix: add a section "Communications" to the rebuild runbook: (1) recreate `comm_signing_keys` in both places (new key is fine, same JSON in both), new AWS keys for the four IAM users, `comm_database_url`, `comm_redis_url`, `comm_redis_password`, each with owner uid and mode as the compose file states; (2) `.env.communications` from `communications.env.example` plus the production values (put a copy on the offline list, or add it to the backup set: it holds no secret); (3) `deploy-communications.sh <sha> --build --with-provisioner`; (4) `.env.ops` and `/etc/cron.d/unnatify-ops-check`; (5) in §9: a password-reset mail arrives, Email health is green, `verify-event-pipeline.sh` passes. Until then, say at the top of the runbook that it covers the CRM only. Then rehearse once (the timed rehearsal was skipped on 13 Dec 2026).
- Where: `docs/runbooks/REBUILD_ON_NEW_HOST.md:36-62`, `deploy/vps/docker-compose.yml:729-741`, `deploy/vps/scripts/backup-offsite.sh:32-34`, `docs/runbooks/BACKUP_AND_RESTORE.md:124-132`

**DOC-02** · release A · High · effort S · known before: no · read

Disaster restore on the same server: writers are left running, and two commands fail as written

- Fix: step 2: `sudo $DC --profile comm stop communications-sender communications-events communications-provisioner` (and `unnatividya-crm-worker` if it runs) before the restore, and start them again after step 7; put the `DC=` line at the top of §4 and §5; write `sudo LOCAL_IMAGE=1 SKIP_MIGRATE=1 …` in both runbooks and `sudo LOCAL_IMAGE=1 …/rollback.sh` wherever a rollback is named; add "if `docker images unnatify-crm` has no such tag: `git checkout <commit>`, build, then deploy". Better: make `LOCAL_IMAGE=1` the default in `deploy.sh` while nothing is published.
- Where: `docs/runbooks/BACKUP_AND_RESTORE.md:279`, `docs/runbooks/REBUILD_ON_NEW_HOST.md:133`, `docs/runbooks/SECRET_KEYS.md:172`, `deploy/vps/scripts/deploy.sh:99-109`

**DOC-04** · release Docs · Medium · effort S · known before: no · read

The LEDGER's release table and "currently running" line stop at 27 Dec; four releases are missing

- Fix: add the rows for `sha-2a316c8` (28 Dec, 0215–0218), `sha-5f881b7` (28 Dec), `sha-3a1b4fa` (30 Dec, 0219), `sha-6778466e` (31 Dec, 0220–0235); rewrite line 41 and `OPERATIONS.md:80`; keep one place only for "running now / rollback" and link to it from the others.
- Where: `docs/LEDGER.md:9-41`, `docs/ops/OPERATIONS.md:80`, `docs/WORKING_RULES.md:121`, `docs/crm/CRM.md:123-124`

**DOC-05** · release Docs · Medium · effort M · known before: no · read

Status words: 74 lines in 17 module docs still say "not released" or "not committed" for work that is live

- Fix: one pass that replaces these cells with "deployed <date> (`sha-…`)" from the LEDGER; then a small check in CI (`tests/` already reads docs for the help centre): fail when a module doc holds "not released" or "not committed" while `CRM.md` says the tree is deployed. Write the release into the status cell at deploy time as part of the release steps (`release:notes` could print the list of cells to change).
- Where: `access-permissions.md`, `core-records.md`, `reports-analytics.md`, `telephony.md`

**DOC-06** · release Docs · Medium · effort M · known before: partly · read

BACKLOG: open lines that are done, numbered items that have fallen out, and a priority key written for "before launch"

- Fix: one clean-up pass (strike the done lines, carry BE-17/41/44 back in under their new ids from 05-backend, define or drop OPS-2/OPS-13); change the priority key to "P1 = owed because a client is live", move the six items above into it; give every open line an owner (owner / engineering) and a size.

**DOC-08** · release Docs · Medium · effort S · known before: no · read

`OPERATIONS.md` and `deploy/vps/README.md`: release steps of past releases stay in the live procedure

- Fix: move §2.2 to the LEDGER entries of those releases; keep in §2 a short "after every deploy" list (health, Caddy when the Caddyfile changed, comm and voice-bot containers when their folders changed: see 07-infra-supply OPS-13); correct the lines above.
- Where: `docs/ops/OPERATIONS.md:110-242`, `MONITORING.md`, `COMM_SES_EVENTS_DLQ.md`, `deploy/vps/README.md:145`

**DOC-09** · release Docs · Medium · effort M · known before: partly · read

Emergency documents depend on files that are not in the repository

- Fix: copy the few steps that are still valid into the runbooks (key rotation for the comm files, the kill switches with their setting names, the website deploy order); stop citing the archive for anything operational. The README's own rule says this ("then fix the doc here so the next person doesn't need the archive").
- Where: `docs/runbooks/SECRET_KEYS.md:41,45,46`, `docs/ops/OPERATIONS.md:245`, `docs/unnatividya/UNNATIVIDYA.md:82`, `apps/unnatividya/docs/CMS_PUBLISHING_DEPLOYMENT.md`

**DOC-16** · release Docs · Medium · effort S · known before: partly · tested

Help pages that leave out what the product really does: undo of a merge, dates in an import, what a privacy deletion keeps

- Fix: three page corrections now (one sentence each, with the list of what stays); the product fixes are INT-09, INT-17, ENT-02.

**DOC-18** · release M · Medium · effort – · known before: partly · read

Why the present tests did not catch this audit's High findings

- Fix: see "The smallest set of new tests" below.

**DOC-19** · release G · Medium · effort M · known before: partly · read

The access check covers the workspace wall and the role, not the record, the field or the module

- Fix: a fourth pass, "counsellor with own records only, ids of a colleague's records", over the same route list, with seed rows for the tables that are empty today; treat the public list route by route.

**DOC-20** · release L · Medium · effort M · known before: partly · read

"CI green" and "safe to release" are different lists, and the second one exists only as prose

- Fix: one script `npm run release:check` that runs exactly what the complete run is (CI's steps in CI's order, then the row-security runs, then the browser checks when their settings are given) and prints one line per step; give CI's unit job a PostgreSQL and a Redis so the eleven groups run; let the CI loop take `.cjs` smokes too.

**DOC-07** · release Docs · Low · effort S · known before: no · read

`CRM.md` and `WORKING_RULES.md`: facts that no longer hold

- Fix: correct the lines; take dated "latest is" facts out of the rules file altogether.

**DOC-11** · release Docs · Low · effort S · known before: no · read

The OpenAPI document does not know the answer 200, which the API has given since 31 Dec 2026

- Fix: add the 200 answer and the `capture` object to the three POST routes, correct the 409 text; extend the test to compare 2xx codes with what `captureStatus` can return.
- Where: `src/lib/server/api-reference.ts:39,73,86,96`, `src/lib/server/capture/answer.ts:34-37`, `src/app/api/v1/leads/route.ts:61-71`, `src/help/articles/connect/api-reference.md:107-117`

**DOC-12** · release M · Low · effort S · known before: no · read

`env:check` cannot see settings read through a helper, outside `src/`, or documented and unused

- Fix: let the check also match quoted setting names passed to the known helpers and scan `scripts/ops`, `scripts/*.ts` run in containers and the two Python services; drop the three unused names; comment `CRM_IMAGE` out in the example.
- Where: `scripts/check-env-documented.js:21-28`, `scripts/worker.ts`, `OPERATIONS.md:299`

**DOC-13** · release M · Low · effort S · known before: yes · read

91 comments in 79 code, migration and deploy files cite documents that are gone

- Fix: in the deploy and env files, replace the pointer by one sentence of the fact or by the module doc; leave migrations alone (released files must not change).
- Where: `deploy/vps/docker-compose.yml`, `deploy/vps/scripts/comm-service-role.sh`, `publish-scheduled-articles.sh`, `deploy/vps/sql/notifications-id-payload.sql`

**DOC-14** · release Docs · Low · effort S · known before: no · read

Map and links: two runbooks are not on the map; three paths in module docs are wrong

- Fix: add the two runbooks to the map and to `communications-email.md`; correct the three paths.

**DOC-17** · release Docs · Low · effort S · known before: no · read

What the coverage test and the "affected pages" script cannot see

- Fix: fill `WITHOUT_HELP` with the public screens and a reason, or write the three short pages people ask about (booking as a student sees it, the AI app consent screen, the upload link); let `affected.ts` also map changed server files to pages through the API addresses a screen calls; add "date the Latest update heading" to the release steps.

