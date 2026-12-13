# 02 — Backend audit: reliability, data integrity, performance, code quality

**Scope:** `crm/` server side (src/lib/server, src/lib/repositories, src/lib/db, src/app/api, scripts/worker.ts, migrations, db-bootstrap, deploy/vps compose). Read-only review, 2026-12-03.
**Target scale used for ratings (owner, 2026-12-03):** 10–50 workspaces, up to 500 users, a few million leads in total, campaigns of 50K+ recipients, one VPS (Postgres 16, Redis 7, one web container, one worker container).
**Status:** complete. The reviewer stopped before adding B6 and B21 to the prior-findings table; B21 (duplicated user type and "oldest user" actor) is still partly open, see D8 and D10 below.

Evidence is `path:line` for lines actually read. Paths are relative to `crm/`.

---

## Findings (most severe first)

### BE-1 · Critical · Automation "update field" writes any column, with the column name pasted into SQL
- **Evidence:** `src/lib/repositories/automations-postgres.ts:283-303` (`normalizePatchField` only strips a `lead.` prefix; `updateTable` builds `"${column}" = $n` from the keys); `:319-330` (`update_field`/`update_lead`/`update_opportunity` take `field` straight from the node config). Saving/publishing checks only the node *type* (`assertWorkflowStepsSupported`, `:1158-1166`). Who can author: `src/app/api/automation-v2/route.ts:19-25` and `[id]/publish/route.ts:7-13` use `requireInternalUser`, whose only further gate is the role's Automations module permission by URL prefix (`src/lib/server/auth.ts:206-207, 242-252`; `src/lib/module-access.ts:33, 112-115`); `createAutomationForTenant`/`publishAutomationForTenant` (`automations-postgres.ts:1206-1240, 1272-1300`) check only that the module is on. So any role allowed to edit automations — not just workspace admins — can do this.
- **Failure scenario:** a user whose role can edit automations (e.g. a team lead) creates a live automation (POST without `asDraft` makes it active, version 1) "on LEAD_CREATED → update field `tenantId` = <other tenant id>" or `ownerId`, `deletedAt`, `mergedIntoId`, `score`, `id`. Every new lead silently moves to another workspace or is hidden. A field name containing `"` (e.g. `status" = (select ...), "name`) breaks out of the identifier and gives arbitrary SQL in the `SET` clause, running as the app role that owns the schema and has BYPASSRLS. Even without malice, a typo'd field name makes every run fail with a Postgres error.
- **Fix:** allow-list writable fields per table (the same list the record forms use, plus custom fields through the custom-field repository), reject everything else at save and publish time, and route the write through the lead/opportunity repositories so field permissions, audit and validation apply. Require an automation-admin permission to create/publish. Quote identifiers with a real quoting helper as defence in depth.
- **Effort:** S (allow-list + permission), M (route through repositories).

### BE-2 · Critical · Public form submissions run assignment and automations on a second connection that can't see the new lead
- **Evidence:** `src/lib/repositories/forms-postgres.ts:571-575` wraps the whole submission in `withTransaction` (connection A). Inside it the lead is inserted on A (`:614-630`), then `distributeRecord(...)` (`:636`) and `runAutomationsForEvent(...)` (`:638`) are awaited. Both open their *own* transaction on a new pooled connection B (`src/lib/server/distribution-engine.ts:781-789`; `automations-postgres.ts:1523`). Under READ COMMITTED, B cannot see A's uncommitted lead. `Task.leadId` and `Activity.leadId` have FKs to `Lead` (`db-bootstrap/base-schema.sql:6081, 4489`). The form flow never writes the distributed owner back on A (only into the object passed to automations, `:637`). The same file already works around this for voice-bot calls ("queued once the lead is committed", `:572-573`).
- **Failure scenarios (the main lead source for admissions):**
  1. **Leads from forms are never assigned.** Distribution's `update "Lead" set "ownerId" … where id = $4` on B matches 0 rows, but the round-robin cursor / fairness credit and the assignment log are still written, so the rotation advances and reports show an assignment that never happened.
  2. **Automations either do nothing or hang for 30 s.** "Update field" steps match 0 rows. A "create task"/"log activity" step inserts a row whose FK check must wait for A's uncommitted lead, while A is waiting (in Node) for the automation to finish — a cross-connection deadlock Postgres can't detect. It ends only when `statement_timeout` (30 s, `pool.ts:34`) cancels B; the step is recorded FAILED and the visitor's form submit takes 30+ s.
  3. **Pool exhaustion.** Each submission holds two of the process's 10 connections; a burst of 5+ simultaneous submissions (an admissions ad going live) leaves every other request in every workspace waiting for a connection.
- **Fix:** do assignment inside A (pass `client` into `distributeRecord`'s resolution and update), and run automations, webhooks and app events *after* commit (collect them, as `enquiry.pending` already does). Better: route form submissions through `createLeadForTenant` so forms, the app, imports and the API share one creation path (see the duplication inventory). Add a smoke test: form submit with a round-robin rule and a "create task" automation.
- **Effort:** S (move calls after commit), M (single creation path).

### BE-3 · Critical · Delayed automation steps can run twice, and a failing step retries forever
- **Evidence:** `automations-postgres.ts:1664-1726`. Due rows are read with no lock (`:1668-1676`); each is processed in its own transaction guarded by `pg_try_advisory_xact_lock` (`:1679-1681`), but the row's `status = 'PENDING'` is never re-checked after the lock is taken. The failure branch (`:1712-1722`) writes the retry inside the same transaction the failure happened in.
- **Failure scenario A (double run):** tick A and tick B (overlapping ticks — see BE-19 — or `/api/automation-v2/process-due`, which any tenant admin can call while the worker runs, `src/app/api/automation-v2/process-due/route.ts:7-20`) both read the same PENDING row. A locks, runs "send email"/"webhook", commits COMPLETED, lock released at commit. B then gets the lock (A is done) and runs the workflow again: the lead gets the email twice, the webhook fires twice.
- **Failure scenario B (poison job):** a step fails with a database error (constraint, bad cast, unknown column — e.g. BE-1). Postgres has aborted the transaction, so the `update "AutomationQueue" set status = 'PENDING'|'FAILED' ...` in the catch fails too, `withTransaction` rolls back, and the row stays `PENDING` with `attempts` unchanged. It is picked up again every minute forever, re-running any side effects that happened before the failing step (emails, HTTP calls), and never reaches FAILED.
- **Fix:** claim with `update "AutomationQueue" set status='RUNNING', attempts=attempts+1, "leaseExpiresAt"=… where id=$1 and status='PENDING' returning …` (or `select … for update skip locked`), run the workflow, then write the outcome in a *new* transaction (or use a savepoint around the workflow so the catch can still write). Add a lease-recovery path like the outbox's.
- **Effort:** S.

### BE-4 · High · Five automation steps offered in the builder do nothing: commissions, points, badges and "distribute" are never applied
- **Evidence:** the builder lists `distribute_lead`, `calculate_commission`, `award_points` (`src/app/dashboard/automations-v2/[id]/builder-shared.tsx:26, 32-33`), and the server accepts them on save/publish (`AUTOMATION_NODE_TYPES`, `src/lib/repositories/automations-postgres.ts:1150-1153`, incl. `distribute_opportunity`, `evaluate_badges`). The executor `executeAutomationAction` (`:305-919`) has branches for every other type (grep of `type === "…"`, `:319-889`) but none for these five, so it falls through and returns; the run is logged as completed (`:1099-1104`). The functions that would do the work — `calculateAndRecordCommissionForOpportunity` (`src/lib/server/commission.ts:275`), `awardPointsForEvent` (`src/lib/server/gamification.ts:378`), `evaluateBadgesForEvent` (`src/lib/server/badges.ts`) — are referenced only by tests (dead-export scan below). The only production writer of the commission ledger is the manual adjustment (`src/lib/server/payouts.ts:716-760`).
- **Scenario:** an admissions partner programme is set up exactly as the builder help text describes ("Calculate Partner Commission … records the commission", `builder-shared.tsx:406`). Deals close, the automation shows green "Completed" runs, and no commission is ever recorded; payout cycles come out empty or rely on manual corrections. The same for gamification points/badges and automation-driven lead distribution.
- **Fix:** add the five branches (calling the existing functions with the transaction client), add an executor test that every type in `AUTOMATION_NODE_TYPES` has a handler, and fail the run loudly for an unhandled type instead of passing through.
- **Effort:** S.

### BE-5 · High · Automations run inside a database transaction while making outbound HTTP calls with no timeout
- **Evidence:** every live run is `withTransaction(user, …executeAutomationWorkflow(…, { client }))` (`automations-postgres.ts:1523-1534, 1595-1606, 1679-1724`). Inside, the `webhook` step is a bare `fetch(String(nodeData.url), …)` with no timeout, no `assertSafeOutboundUrl`, and the response status ignored (`:861-867`); `call_app_action` makes an app call (`:875-887`). The telephony webhook route *awaits* automations (`src/lib/server/telephony-webhook.ts:169, 241`). Pool size is 10 per process (`src/lib/db/pool.ts:31`); Postgres has no `idle_in_transaction_session_timeout` set anywhere (grep), and `statement_timeout` (30 s) does not apply to a transaction waiting on Node.
- **Failure scenario:** a customer points an automation webhook at a slow or black-holed endpoint. Each lead created (form, import, API) opens a transaction and holds one of the web process's 10 connections until the TCP connect gives up (minutes). Ten such leads in flight and every request of every tenant waits for a connection, then fails with "timeout exceeded when trying to connect". Row locks taken by earlier steps (`update "Lead"`) are held the whole time, so edits to those leads block too. Plivo callbacks that trigger automations wait as well, time out on Plivo's side and are re-sent. The webhook step also never reports failures (non-2xx is "success"), and can reach internal addresses (SSRF), unlike the subscription webhooks.
- **Fix:** never do network I/O inside the transaction: record side effects as outbox rows (the webhook outbox already exists, with timeout, SSRF guard, retries, signing) and send after commit. Add `AbortSignal.timeout` everywhere. Set `idle_in_transaction_session_timeout` (e.g. 60 s) on the role. Run event automations from a queue, not inside the triggering request.
- **Effort:** M.

### BE-6 · High · Message and webhook sending: ~50 messages and ~25 webhooks per minute for the whole platform, first-come-first-served across tenants (prior B2 still open)
- **Evidence:** `scripts/worker.ts:79-80` (`processCommunicationOutbox(50)`, `processWebhookOutbox(25)`), repeat every 60 s (`worker.ts:56, 140-143`); `src/lib/server/communications.ts:1253-1320` sends one message at a time; `src/lib/server/webhook-outbox.ts:212-238` delivers one at a time, 15 s timeout each (`:24`), oldest first across all tenants (`order by "createdAt"`), and a throttled row keeps its `createdAt` so it stays at the head (`:121-135`, order at `:218`). Each send does ~6–10 queries (provider, sender, claim, update, delivery event, activity, automations, webhook/app event).
- **At the target scale:** a 50,000-recipient campaign needs ~1,000 minutes (≈17 h) of outbox ticks; during that time every other tenant's messages (OTP-style admissions notices, task reminders sent as messages, case replies) queue behind it, because selection is global FIFO by `nextAttemptAt`. A 50K-lead import with a `LEAD_CREATED` webhook subscription creates 50K outbox rows ⇒ 33 h of webhook backlog for *all* tenants. One tenant's dead webhook endpoint (15 s timeout × 25) consumes a whole 6-minute tick per minute — the queue falls behind permanently.
- **Fix:** (1) drain continuously within a time budget (loop until empty or ~50 s), with N parallel sends; (2) pick work round-robin per tenant (e.g. `distinct on ("tenantId")` batches, or per-tenant BullMQ jobs), with per-tenant and per-provider rate limits; (3) a circuit breaker per webhook subscription (skip a subscription with ≥N consecutive failures for a cool-down instead of spending 15 s per row); (4) separate transactional vs marketing lanes so a campaign can never delay a reminder.
- **Effort:** M.

### BE-7 · High · Per-record reports read every matching record into memory with OFFSET paging (prior B1 fix trades wrong numbers for O(n²) and OOM)
- **Evidence:** `src/lib/server/report-scope.ts:167-188` (`readAllPages` loops `page=2..N`, accumulating all rows); callers `src/lib/server/inbuilt-reports.ts:58-60` used at 20 sites (e.g. `:492-493, 633-634, 861-862, 1508-1510, 1724-1726, 1866-1872`). Each page is a full list query: `count(*)` + data with `offset` + 4 enrichment queries (`src/lib/repositories/leads-postgres.ts:384-407`).
- **At the target scale:** a workspace with 500K leads and an "all time" filter (an option on the filter bar, and what scheduled reports/exports may carry) runs 500 pages; offsets sum to ~125M row visits, 500 full counts, ~3,000 queries, and holds 500K formatted lead objects (custom fields, owner name, next task) in the web process — several hundred MB to GBs. Two managers opening such reports (or a dashboard auto-refresh) can exhaust the single web container's memory and take the app down for everyone; the request also exceeds any proxy timeout. Rows inserted while paging shift offsets (duplicates/skips).
- **Fix:** move each per-record calculation to SQL (most are group-bys over stage history/timestamps), or stream with keyset paging (`where id > $last order by id`) and aggregate incrementally without keeping rows. Cap "all time" for these reports or run them as background report jobs with results cached in the existing rollup tables.
- **Effort:** L (per report), S (keyset + streaming aggregation as a stopgap).

### BE-8 · High · "Fuzzy name" duplicate scan is O(n²) in the web process and ignores its limit
- **Evidence:** `src/lib/repositories/dedupe-postgres.ts:218-249` — loads every lead with a company (no limit, `:225-230`), groups by lower-cased company, then compares every pair inside each group with `textSimilarity`, awaiting an upsert per match; `found` is never checked against the `limit` argument of `runDedupeScanForTenant` (`:155`).
- **Scenario (education data):** admissions leads usually have company blank or a filler value ("NA", "Self", "Student", the school name). One group of 40,000 leads = 800M similarity calls, run synchronously between awaits on the web server's single event loop: the whole CRM stops answering every tenant's requests until it finishes or the container is killed; any matches found are written one row at a time with no cap.
- **Fix:** do it in SQL with `pg_trgm` (`similarity(name, …) > threshold` using the existing `Lead_name_trgm_idx`, pairs limited per run), skip groups above a size cap and filler companies, run it as a background job, honour `limit`.
- **Effort:** M.

### BE-9 · High · Communication outbox can send the same message twice; provider HTTP call has no timeout
- **Evidence:** `communications.ts:1253` takes `now` once per tick; every claim in the loop uses that stale `now` both for the lease check and the new lease (`:1284-1292`: `leaseExpiresAt = now + 5 min`). `sendGenericHttp` calls `fetch(endpointUrl, …)` with no `signal` (`:1052-1057`). The SENT/QUEUED write-back is `where id = $3` with no check that this run still owns the lease (`:1297, 1308-1312`).
- **Failure scenario:** a tick sending 50 messages through a slow provider (no timeout, so one hung request can last minutes) is still running after 5 minutes. Its next claims are written with leases that are *already expired* (tick start + 5 min). The next tick (every 60 s, realtime concurrency 5 — overlapping ticks are allowed) sees `status='SENDING' and leaseExpiresAt <= now` and claims and sends the same message again. The recipient gets duplicates; with SMS/WhatsApp that is paid twice. A hung provider also blocks the whole outbox until the 10-minute tick timeout, which does not cancel the work (BE-19).
- **Fix:** compute the claim time and lease per message (`now()` in SQL), add `AbortSignal.timeout(15000)` to `sendGenericHttp`, guard the final update with the lease (`and status='SENDING' and "leaseExpiresAt" = $lease`), and pass a provider idempotency key (outbox id) where the provider supports it.
- **Effort:** S.

### BE-10 · High · Campaign launch can double-send after an interruption and can send drip steps early
- **Evidence:** `src/lib/server/marketing-communications.ts:495-540`: per recipient and step, three separate autocommit writes — `queueCommunicationForTenant` inserts a QUEUED outbox row with `nextAttemptAt = now` (`communications.ts:866-899`), then `update … "nextAttemptAt"` for the step delay (`:517`), then the `MarketingCampaignRecipient` insert (`:518-536`). Resume skips only entities that already have a recipient row (`:488-492`). `MarketingCampaignRecipient` has no unique constraint (`migrations/0021_marketing_communications.sql:54-77`, only two plain indexes).
- **Failure scenario:** the worker restarts (deploy) between the outbox insert and the recipient insert → on resume the lead has no recipient row, so a second outbox row is queued: the person gets the campaign twice. For a 3-step drip, the outbox worker can pick up step 2/3 in the gap before the delay update lands and send them immediately. 50K recipients × ~10 queries each (suppression, opt-out, fatigue ×2, template, monthly counter, insert, activity, update, insert) ≈ 500K queries per launch.
- **Fix:** insert outbox + recipient in one transaction with the final `nextAttemptAt` passed in (no follow-up update); add `unique ("campaignId", "entityId", "stepOrder")` and insert-or-ignore; batch the suppression/opt-out checks per 200 recipients.
- **Effort:** S–M.

### BE-11 · High · Outbound calling "quiet hours" and agent working hours are checked on the server's UTC clock
- **Evidence:** `src/lib/server/telephony-webhook.ts:37-50` (`isWithinQuietHours` uses `now.getHours()`; its comment says it copies the marketing quiet-hours logic, which has since been fixed to use the workspace zone — `src/lib/server/communications.ts:1415-1434`); used before every click-to-call dial (`telephony-webhook.ts:66-80`). `src/lib/server/agent-availability.ts:32-42` (`isWithinWorkingHours`, same pattern, used at `:135`). No `TZ` is set in `deploy/vps/docker-compose.yml` or the Dockerfile (grep), so the containers run in UTC.
- **Scenario (Indian admissions):** the default 21:00–09:00 quiet window is applied as 21:00–09:00 UTC = 02:30–14:30 IST. Counsellors are blocked from calling all morning, and calls are allowed from 21:00 to 02:30 IST — the opposite of the intent, and outside the calling hours Indian telemarketing rules expect. Agents marked "working 09:00–18:00" show as unavailable until 14:30 IST.
- **Fix:** use `zonedWallClockParts(now, await getTenantTimeZone(tenantId))` (already in `src/lib/server/date-format.ts:35`) in both functions; add a unit test with Asia/Kolkata.
- **Effort:** S.

### BE-12 · High · Errors swallowed *inside* a transaction silently roll back the whole operation while the API reports success
- **Evidence:** `.catch(() => undefined)` on a statement run with the transaction's client: `automations-postgres.ts:1237` (create), `:1298` (publish), `:1363` (update) — each is the last statement before `commit`; `src/lib/repositories/leads-postgres.ts:251` (`flagAuditLogIfAnomalous(…, client)` inside every lead/opportunity audit write); `forms-postgres.ts:648`; `communications.ts` fallback re-queue inside the caller's transaction (`queueCommunicationForTenant(…, client).catch(() => undefined)`, `:912-929`). `withTransaction` (`src/lib/db/transaction.ts:12-31`) just issues `commit`.
- **Why it matters:** once any statement fails, Postgres aborts the transaction; JavaScript catching the error does not un-abort it. `COMMIT` on an aborted transaction is answered with `ROLLBACK` and **no error**, so `withTransaction` returns normally. Scenario: the AuditLog insert fails (e.g. a JSON value Postgres rejects, a user id FK on a deleted user) during "Publish automation" → the API returns 200 with the new version, nothing was saved, and the builder shows it as published. Same for a lead update whose anomaly-flag update fails: the lead edit is lost without an error.
- **Fix:** inside a transaction, either let errors propagate or wrap best-effort statements in `savepoint … / rollback to savepoint` (as `logMessageActivity` already does, `communications.ts:1138-1158`). Add a guard in `withTransaction`: check the `COMMIT` result's `command === 'COMMIT'`, otherwise throw.
- **Effort:** S.

### BE-13 · High · The tenant SMTP sender is a hand-written SMTP client that won't work with most providers and can corrupt or inject mail
- **Evidence:** `communications.ts:1066-1132`. Port 587 is treated as plain text (`secure = … || port === 465`) and there is no `STARTTLS`, then `AUTH PLAIN` with the password is sent in clear (`:1112-1114`). Replies are matched with `buffer.includes("\n250") || buffer.startsWith(code)` (`:1088-1094`); a `5xx`/`4xx` reply is never recognised, so failures become `SMTP_TIMEOUT` after 15 s (`:1101`). The message is `From/To/Subject/Content-Type` + body + `\r\n.` with no dot-stuffing, no CRLF stripping of subject/recipient, no `Date`/`Message-ID`/`MIME-Version`, no RFC 2047 encoding (`:1108`). The platform's own mail uses nodemailer (`src/lib/server/system-email.ts:1, 42`).
- **Failure scenario:** a school configures Gmail/Office 365/SES on 587: every send fails (server requires STARTTLS) or, on a server that allows it, the password crosses the network unencrypted. A rejected recipient (`550`) costs 15 s and is retried 5 times, holding up the single-threaded outbox (BE-6). A body line starting with "." is truncated/altered; a subject or recipient containing CRLF injects headers or SMTP commands. Missing `Date`/`Message-ID` raises spam scores; Hindi/Tamil subjects arrive garbled.
- **Fix:** replace with nodemailer (already a dependency) using `requireTLS` on 587, pooled transports per provider config, and proper error mapping (permanent 5xx → FAILED immediately, 4xx → retry). Delete the hand-rolled client.
- **Effort:** S.

### BE-14 · High · Journey enrolment restarts from the first record on every run, so large audiences are never fully enrolled
- **Evidence:** `src/lib/server/marketing-journeys.ts:393-466` — `afterId` starts at `null` on every call (`:406`) and is never saved; a run stops after its time budget (`:458`) and only records `enrollmentPending = { by, since }` (`:462-465`), not where it got to. The worker calls it for *every* ACTIVE journey with continuous enrolment or a pending enrolment, one after another, 45 s each (`:1114-1126`), every minute, errors swallowed with no log (`:1123`). Each record costs a collision check, an insert, an automation run (`enrollRecordsInAutomation`, synchronous per record with its own transaction) and an attribution write (`:425-452`).
- **At the target scale:** a journey whose audience is 200K leads processes maybe a few thousand records per 45 s run; the next run starts again at the lowest lead id, re-reads the already-enrolled ones, and runs out of budget at about the same place. Leads further down the id order are never enrolled. With 10 such journeys across tenants a tick needs 7.5 min of the 10-minute timeout, ticks overlap (BE-19), and the operational queue is busy permanently. Enrolment insert and automation run are separate commits, so a crash in between leaves a record "enrolled" whose first step never ran.
- **Fix:** persist the cursor (`enrollmentPending.afterId`) and resume from it; for continuous enrolment, only consider records created/updated since the last completed pass (watermark) instead of rescanning the audience; run each journey as its own tenant-tagged job with fairness; enqueue automation runs rather than executing them inline.
- **Effort:** M.

### BE-15 · High · Marketplace scheduled sync only ever looks at the 200 newest records, and skipped installs block real ones
- **Evidence:** `src/lib/server/marketplace-sync.ts:132-137` — `fetchModuleRecordsForSync` reads page 1 of 200 from the normal list (default order newest `createdAt` first, `leads-postgres.ts:334-337`) and then filters *those* by `updatedAt > since` in memory. `processDueAppSyncs` (`:241-255`) selects due configs with `limit 25` and no `order by`; `runSyncForInstall` returns `{ skipped: true }` without touching `lastSyncedAt` for APP_TO_CRM configs, uninstalled apps and tenants with the module off (`:176-183`), so those rows are due on every tick. `incrementSyncCount` is check-then-insert (`:158-168`). The sync actor is `{ id: appId, tenantId }` (`:185`), not a user.
- **Scenario:** a workspace with 20K leads connects an SIS/ERP app with a 15-minute CRM→app sync. Edits to any lead outside the 200 most recently *created* are never sent — the app's copy silently drifts, which is exactly what this "reconciliation" job exists to prevent (its own comment, `:170-175`). Once 25 configs are permanently "skipped", the unordered `limit 25` can return only those and no real sync runs again. Concurrent ticks or "sync now" can double-insert the daily usage row.
- **Fix:** query records by `"updatedAt" > $since order by "updatedAt", id` with keyset paging until done (a dedicated SQL query, not the UI list); always advance `lastSyncedAt` (or exclude non-syncable configs in the SQL) and `order by "lastSyncedAt" nulls first`; claim each config with a lease; `insert … on conflict do update` for usage.
- **Effort:** S–M.

### BE-16 · High · Background sweeps skip rows without marking them, so a few "stuck" rows can starve everyone (pattern)
- **Pattern:** a sweep selects `limit N` due rows across all tenants, then `continue`s past rows it can't handle without changing them; they stay due and come back first next minute. Instances read:
  - case SLA warnings/breaches: `src/lib/repositories/cases-postgres.ts:810-815, 830-835` — cases of tenants whose Service Desk module is off are skipped; 200 such overdue cases fill both batches every minute and SLA escalation stops for every tenant. The flag update has no `… is null` guard, so overlapping ticks fire the automations twice.
  - campaign launches: `src/lib/server/marketing-communications.ts:573-590` — a running campaign whose launcher was deleted or moved is skipped forever; 5 of them (`limit 5`) stop every campaign launch on the platform.
  - marketplace syncs (BE-15) and NBA refresh (BE-28).
  - task reminders: `src/lib/repositories/tasks-postgres.ts:948-978` — no claim (select, then `update … where id`), so overlapping ticks remind twice; message shows `new Date(task.dueAt).toLocaleString()` on a UTC/en-US server (`:971`).
- **Fix:** in every sweep, resolve the skip condition in SQL (join `Tenant`/module state) or mark the row (cancelled/next check time), order deterministically, and claim with a conditional update (`… where id = $1 and "x" is null returning id`).
- **Effort:** S per sweep.

### BE-17 · High · Two people editing the same lead or opportunity silently overwrite each other; edits wait for automations and recommendations
- **Evidence:** `src/lib/repositories/leads-postgres.ts:634-692`: the current row is read *outside* the transaction (`fetchRawLead`, `:635`), every column is recomputed from that snapshot and the update writes all of them (`:658-674`) with no version/`updatedAt` check; the audit diff is computed against the same stale snapshot (`:683`). After commit the request awaits `runAutomationsForEvent`, `enqueueAppEvent`, `refreshNextBestActionsForRecord` and the rollup invalidation (`:688-691`). `updateOpportunityForTenant` follows the same read-then-rewrite pattern (`opportunities-postgres.ts:634-646`). No route accepts `If-Match`/an expected version (grep).
- **Scenario:** counsellor A changes a lead's status to "Applied" while B, with the lead open, fixes the phone number. B's save writes the old status back: the application status is lost, the audit log says B changed nothing but the phone, and automations keyed on status don't re-run. Two managers moving an opportunity's stage at once produce inconsistent stage history. Every save waits for all matching automations (including their outbound HTTP calls, BE-5).
- **Fix:** update only the fields present in the PATCH (`set col = coalesce(...)` or a dynamic patch, as `tasks-postgres.ts:544-552` already does), lock the row (`select … for update`) inside the transaction for the diff, and accept an optional `expectedUpdatedAt` that returns 409 when stale. Move automations/NBA to the queue so the response doesn't wait.
- **Effort:** M.

### BE-18 · Medium · A suspended workspace keeps running: API keys work and all background sending continues
- **Evidence:** interactive auth refuses suspended tenants (`src/lib/server/auth.ts:136-139`), but `authenticateApiKeyRequest` never checks `Tenant.status` (`src/lib/repositories/api-keys-postgres.ts:279-321`). Worker sweeps don't join `Tenant` for status: outbox (`communications.ts:1255-1263`), webhooks (`webhook-outbox.ts:214-220`), automations (`automations-postgres.ts:1668-1676`), campaign launches (`marketing-communications.ts:573-582`). Only module health and two report sweeps filter `t.status = 'ACTIVE'` (grep: `module-health.ts:388,404,415`, `inbuilt-reports.ts:1960,4434`).
- **Scenario:** you suspend a customer for non-payment or for spamming; their 50K campaign keeps sending on your provider account, their integrations keep writing leads through `/api/v1`, SCIM keeps provisioning.
- **Fix:** one `isTenantActive` check in API-key/SCIM auth and in every cross-tenant sweep (`join "Tenant" t on t.id = x."tenantId" and t.status = 'ACTIVE'`); pause running campaigns on suspend.
- **Effort:** S.

### BE-19 · Medium · Recurring-job mechanics: timeouts don't stop work, ticks overlap, stale schedules are never removed
- **Evidence:** `scripts/worker.ts:126-138` — `withTimeout` races a timer but the processor keeps running; BullMQ then treats the job as failed and the next tick starts. Repeatables are registered with the deprecated `queue.add(name, {}, { jobId, repeat: { every } })` (`:172-184`) and never cleaned up; an unknown name throws `Unknown job` (`:191-195`) and is dead-lettered (`:307-319`). BullMQ adds the next repeat when a job *starts*, and realtime/operational concurrency is 5 (`src/lib/server/job-registry.ts` `DEFAULT_CONCURRENCY_BY_CLASS`), so a slow tick and the next tick of the same job run together.
- **Scenarios:** (1) overlapping ticks are exactly what turns BE-3/BE-9 into duplicate sends; (2) changing a job's `repeatMs` in the registry creates a second repeat schedule while the old one stays in Redis — the job now runs on both cadences; (3) removing or renaming a job leaves its schedule firing every minute, writing a dead-letter row and a Sentry error each time.
- **Fix:** move to `queue.upsertJobScheduler(name, { every })` and, at start-up, remove schedulers not in the registry; make every tick single-flight (a Redis lock per job name or BullMQ group concurrency 1); pass an `AbortSignal` into processors so a timeout actually stops them.
- **Effort:** S.

### BE-20 · Medium · Indexes that don't fit the hot queries
- **Evidence:**
  - Cross-tenant queue scans lead with `status`/time, but the indexes lead with `tenantId`: `CommunicationOutbox_due_idx ("tenantId", status, "nextAttemptAt")` vs. the worker's `where status='QUEUED' and "nextAttemptAt" <= $1 order by "nextAttemptAt"` (`communications.ts:1255-1263`); `AutomationQueue_tenant_status_runAt_idx ("tenantId", status, "runAt")` vs. `automations-postgres.ts:1668-1676`. Postgres 16 (compose) has no B-tree skip scan, so these become full scans of growing tables every minute.
  - Lead list "sort by last activity" is a correlated `max("createdAt") from "Activity" where "leadId" = "Lead".id` with no `tenantId` (`leads-postgres.ts:332`); Activity's only lead index is `("tenantId", "leadId")` (base schema). Sorting a 200K-lead list evaluates that per lead.
  - Global search does `notes ilike '%term%'` on Activity (`src/lib/server/crm.ts:2528`) with no trigram index on `Activity.notes`, plus `order by "updatedAt"` with no index → full scan of the tenant's activities (the biggest table) on every search; phone search uses `regexp_replace(phone…) like '%…%'` (`crm.ts:2520-2522`, `leads-postgres.ts:316-318`), which can't use any index and turns the whole OR into a scan. LIKE wildcards in the term are not escaped in global search.
  - Audit log search uses `ilike` on `entityType/entityId/action` (`crm.ts:554-558`).
- **Fix:** partial indexes for the sweeps (`on "CommunicationOutbox" ("nextAttemptAt") where status='QUEUED'`, same for `AutomationQueue`, `WebhookOutbox`), `Activity ("tenantId","leadId","createdAt" desc)`, a trigram index on `Activity.notes` (or drop notes from global search), a stored normalised-digits phone column with a trigram index, minimum 3-character search terms.
- **Effort:** S.

### BE-21 · Medium · Migrations lock tables and can't be rolled back (prior B18 still open)
- **Evidence:** `scripts/db-migrate-local.js:71-103` runs each file inside `begin … commit`, so `create index concurrently` is impossible (none in any migration — grep). Recent migrations build indexes on live tables non-concurrently (e.g. `0137` trigram/GIN indexes on Lead/Opportunity/Task, `0138`, `0139`). No `lock_timeout` is set, so an `ALTER TABLE`/`CREATE INDEX` waiting behind a long report query queues every later query on that table. Two files share number `0015` (`0015_file_storage.sql`, `0015_pre_vps_cleanup.sql`). There are no down-migrations; `deploy/vps/scripts/rollback.sh` rolls the image back without touching the schema (per wave-2 notes), so any non-additive migration breaks rollback.
- **Scenario at scale:** building `Lead_name_trgm_idx` on 3M leads takes minutes; during that time all lead inserts/updates (forms, imports, API) block — a deploy-time outage.
- **Fix:** support a `-- migrate:no-transaction` marker that runs the file outside a transaction (for `create index concurrently`); set `lock_timeout = '5s'` and retry; adopt expand/contract (additive only, destructive steps a release later) so rollback stays safe.
- **Effort:** S.

### BE-22 · Medium · One VPS, one worker process: single points of failure at the target scale
- **Evidence:** `deploy/vps/docker-compose.yml:2-18` (one `postgres:16-alpine`, no tuning, no replica), `:20-32` (one Redis with AOF — BullMQ needs `noeviction`; no `maxmemory` set, which is the default), `:76-90` (one `worker` container running *all four* queue classes via `tsx`), no `stop_grace_period` (Docker's 10 s default; `Worker.close()` in `scripts/worker.ts:454-462` waits for active jobs, so long imports/exports are killed on every deploy and rely on lease recovery). The web enqueues through BullMQ queues created without `maxRetriesPerRequest`/offline-queue limits (`src/lib/server/job-queue.ts:22-52`), so when Redis is down a request that enqueues (export, import, scoring) waits for ioredis retries before failing.
- **Scenario:** an export that loads a lot into memory or a runaway report in the worker OOM-kills the one worker container; message sending, reminders, SLA escalations and campaign launches stop for every tenant until it restarts (heartbeat health check marks it unhealthy only after ~2 minutes). Each deploy kills in-flight heavy jobs.
- **Fix:** run at least two worker containers (realtime/operational separate from heavy/ml) with memory limits; set `stop_grace_period: 60s`; build the worker to JS instead of `tsx` in production; set `maxRetriesPerRequest: 1` / `enableOfflineQueue: false` on producer queues and fail fast with a clear message; tune Postgres; plan a managed or replicated Postgres before ~10M rows.
- **Effort:** M.

### BE-23 · Medium · Connection-pool sizing and transaction hygiene
- **Evidence:** pool max 10 per process (`src/lib/db/pool.ts:31`), the worker runs up to 15 jobs at once (5+5+3+2, `job-registry.ts` defaults) plus heartbeat/queue work; no `idle_in_transaction_session_timeout`; Postgres container untuned (`deploy/vps/docker-compose.yml:2-18`, default `max_connections`/`shared_buffers`). `withTransaction` (`transaction.ts:25-29`): if `rollback` itself throws (connection dropped), the original error is replaced and the client is released back into the pool with `client.release()` instead of `release(err)`, so a broken connection can be reused.
- **Fix:** size `DATABASE_POOL_MAX` per process from total concurrency (worker ≥ 20), set `idle_in_transaction_session_timeout` and `lock_timeout` on the app role, wrap rollback in try/catch and `client.release(true)` on failure; tune Postgres for the VPS (shared_buffers ≈ 25% RAM, work_mem, effective_cache_size).
- **Effort:** S.

### BE-24 · Medium · Data-retention enforcement is one unbatched statement per table and leaves personal data behind
- **Evidence:** `src/lib/repositories/retention-postgres.ts:100-170`: each rule is a single `update`/`delete … where tenantId and updatedAt < cutoff` over the whole tenant; pool `statement_timeout` is 30 s (`pool.ts:34`). Lead anonymisation clears only `name, email, phone, company` (`:163`).
- **Scenario:** a tenant with 1M old activities enables retention: the first run's `update "Activity" … set notes = null` exceeds 30 s, is cancelled, and is retried every day forever, never finishing (and holding row locks for 30 s each time). "Anonymised" leads still have their email/phone/name in `AuditLog.before/after`, `CommunicationOutbox.recipient/body`, `MarketingCampaignRecipient.recipient`, `TelephonyCallLog` numbers, form submissions and custom-field values.
- **Fix:** batch by id (`… where id in (select id … limit 5000)` in a loop with a time budget); extend anonymisation to the derived tables (or document precisely what is kept).
- **Effort:** M.

### BE-25 · Medium · Privacy erasure runs ~25 separate statements with no transaction, deletes files first, and leaves copies of the data (prior B12 still open)
- **Evidence:** `src/lib/repositories/privacy-postgres.ts:179-270` — autocommit `execute` per table; stored files are deleted (`deletePrivateFile(…).catch(() => undefined)`) before the `FileObject` rows; opportunity/lead deletes are caught and turned into a `blockedReason`. Not touched: `AuditLog` (lead before/after snapshots), `TelephonyCallLog`, `MarketingCampaignRecipient`, `CommunicationDeliveryEvent`, voice-bot calls/sessions, case messages.
- **Scenario:** an erasure fails half-way (FK, timeout, deploy restart): tasks and activities are gone, the lead still exists, files are deleted while their rows remain (broken downloads), and the request can't be cleanly re-run. When it succeeds, the person's name/email/phone remain in audit snapshots and call/campaign logs, so the erasure is not complete under DPDP/GDPR.
- **Fix:** one transaction for the row deletes; remove files after commit (and retry file removal from a queue); add the missing tables or redact them; record exactly what was kept.
- **Effort:** M.

### BE-26 · Medium · No way to delete/off-board a workspace; schema would block it anyway
- **Evidence:** no code path deletes a `Tenant` (grep `delete from "Tenant"` finds only smoke tests). Schema parse of `db-bootstrap/base-schema.sql` + all migrations: 268 tables, 261 with `tenantId`; 242 have a tenant FK, of which only 96 are `ON DELETE CASCADE` and 146 are not; 19 tables with `tenantId` have no FK at all (`ActivityReminder, AutomationOutbox, AutomationQueue, DomainEventOutbox, EmailLog, FieldDefinitionVersion, IntegrationSetting, JobDeadLetter, LeadList, LeadListMember, Notification, PartnerChangeRequest, PermissionTemplate, ReportingOutbox, SearchOutbox, Team, TeamMember, TelephonyCallLog, WebhookOutbox`). Files in storage (recordings, invoices, exports, attachments) are per-tenant folders with no cleanup.
- **Scenario:** a school leaves and asks (DPDP Act / contract) for deletion; there is no tool, and a manual `delete from "Tenant"` fails on the first non-cascading FK, while the 19 FK-less tables would keep orphans if it didn't.
- **Fix:** an off-boarding job: export, then delete per table in dependency order in batches, then files; make tenant FKs consistent (cascade or explicit order); add FKs to the 19 tables.
- **Effort:** M.

### BE-27 · Medium · Email and phone are stored as typed and matched four different ways
- **Evidence:** lead insert stores `payload.email`/`payload.phone` as given (`leads-postgres.ts:529-536`). Matching: import exact `email = $1` (`crm.ts:1636-1643`); form submissions exact `email = $2` (`forms-postgres.ts:604`); distribution `lower(email)` (`distribution-engine.ts:452`); privacy `lower(email)` (`privacy-postgres.ts:40`); case inbound `lower(email)` (`case-inbound-postgres.ts:207`); dedupe `lower(trim(email))` (`dedupe-postgres.ts:122-126,170`). Phone: three normalisers (`plivo.ts:141` E.164 with default country, `dedupe-postgres.ts:128` and `inbuilt-reports.ts:3368` digits ≥7).
- **Scenario:** an admissions form submits `Priya@Gmail.com`; an earlier import had `priya@gmail.com`. The form creates a duplicate lead (exact match), the dedupe screen then flags the pair, distribution's "same owner for same email" sees one owner, and click-to-call vs. search disagree on `09876…` vs `+91 98…`.
- **Fix:** normalise on write (trim + lowercase email; E.164 phone using the workspace country) in one shared module, backfill, add `("tenantId", lower(email))`-style unique-ish rules per tenant setting, and use that module everywhere.
- **Effort:** M.

### BE-28 · Medium · Scheduled Next-Best-Action refresh can get stuck on the same 50 records and can't cover a large workspace
- **Evidence:** `src/lib/server/next-best-action.ts:1027-1062`: per active strategy, picks open records with **no `NextBestActionRecommendation` generated since the cooldown**, `order by r."updatedAt" asc limit 50`. A record for which no rule is eligible produces no recommendation row (`generateRecommendationsForRecord`, `:413-438` returns `[]`; candidates go to `NextBestActionCandidate`, `:510`), so it stays selectable. The job is registered on the **realtime** queue (`job-registry.ts` `nba.processScheduledRefresh`, queueClass realtime), next to message sending.
- **Scenario:** in a 300K-lead workspace, the 50 least-recently-updated open leads match no rule; every minute the job re-scores exactly those 50 and never reaches anyone else, so scheduled recommendations silently stop. Even when it works, 50/min per strategy = 72K records/day, below one large tenant's open-lead count with a 24 h cooldown. The candidate query (`not exists` + function `crm_lead_status_category` per row + sort) scans the tenant's open leads every minute on the realtime queue.
- **Fix:** keep a `lastEvaluatedAt` per record/strategy (or a cursor) and select by that; batch generation in SQL; move the job to the operational queue; size the batch from the open-record count and cooldown.
- **Effort:** S–M.

### BE-29 · Medium · An import or export whose queue push fails stays "Queued" forever; imports have no size cap
- **Evidence:** `src/lib/server/crm.ts:1811, 1826` and `src/lib/server/exports.ts:860` — `enqueue…Job(…).catch(() => undefined)` after the row is committed as QUEUED; `src/lib/server/transfer-recovery.ts` (`recoverStaleTransfers`) only looks at `PROCESSING`/`RUNNING` rows with an expired lease, never `QUEUED`. `src/app/api/integrations/csv/jobs/route.ts:17-23` accepts any number of rows in one JSON body; they are stored as one jsonb value (`crm.ts:1792-1808`) and the claim returns the whole array to the worker on every attempt (`crm.ts:1881-1886`).
- **Scenario:** Redis restarts during a deploy while an admissions officer queues a 30K-row import → the job shows "Queued" forever with no error and nobody is told. A 300K-row upload is parsed in the web process, written as a single ~150 MB jsonb datum, and loaded whole into worker memory per attempt.
- **Fix:** recovery also re-enqueues QUEUED rows older than a few minutes (the enqueue is idempotent by job id); cap rows per job (e.g. 50K) or upload the file to storage and stream it in chunks.
- **Effort:** S.

### BE-30 · Medium · Exports silently stop at 25,000 rows
- **Evidence:** `src/lib/server/exports.ts:372` (`const limit = 25_000`), applied to every module query (`:403-417, 450-468, 499-512, 559-588, 608-687`); `recordCount` is just `rows.length` (`:742-743`), nothing marks the file as truncated; selected-id exports also cut at 25,000 (`:319`).
- **Scenario:** a university with 120K enquiries exports "all leads" for its counselling agency and receives 25,000 rows with no warning; reconciliation with the agency's numbers fails weeks later.
- **Fix:** stream exports in keyset pages to the file (no in-memory CSV string), raise or remove the cap, and when a cap remains, show "first 25,000 of N" in the file name, notification and UI.
- **Effort:** M.

### BE-31 · Medium · Bulk lead delete is a hard delete with no audit trail, no events, and all-or-nothing FK failures
- **Evidence:** `src/app/api/leads/bulk/route.ts:6-24` → `crm.ts:326-328` → `src/lib/repositories/leads-postgres.ts:710-717`: one `delete from "Lead" … and id = any($n)`; no `createAuditLog`, no `LEAD_DELETED` webhook/app event, no cap on `ids`, no soft delete. `Opportunity.leadId` is `ON DELETE RESTRICT` and `Task.leadId` has no delete rule (`db-bootstrap/base-schema.sql:5393, 6081`), and `serverError` maps no FK error (BE metrics).
- **Scenario:** a counsellor selects 300 leads and deletes them; if any one has an opportunity or a task, the whole delete fails with a generic 500. If none do, 300 leads disappear with no audit entry, no undo, and integrations never hear about it (their copies keep the records). Activities lose their `leadId` (`ON DELETE SET NULL`, `:4489`) and become orphans.
- **Fix:** soft delete (`deletedAt`) with the existing archive/purge model, an audit row per lead (or one bulk row listing ids), `LEAD_DELETED` events, a cap (e.g. 1,000), and a per-record result that reports which leads couldn't be deleted and why.
- **Effort:** M.

### BE-32 · Medium · Automations silently skipped above 1,000 events per minute per tenant
- **Evidence:** `automations-postgres.ts:1480-1494` (`checkRateLimitWithAlert … limit: 1000`, then `return []`, documented as "silent, not an error"). Imports create leads through the full create path (`crm.ts:1725-1729`), so each row is an event.
- **Scenario:** a 10,000-row admissions import: automations (welcome SMS, owner assignment tasks) run for roughly the first 1,000 leads per minute and are skipped for the rest, with no record on the lead or the import.
- **Fix:** queue events instead of dropping (AutomationQueue already exists), record a SKIPPED execution with the reason, or let bulk imports opt out explicitly.
- **Effort:** S.

### BE-33 · Medium · Telephony callbacks: duplicate outcome automations and lost call activities
- **Evidence:** `telephony-webhook.ts:274-301` reads `existing` without a lock, computes `wasTerminalAlready`/`shouldFireOutcomeAutomations` from that read; the update (`:347-374`) has no status condition. The activity "claim" sets `activityClaimedAt` (`:324-329`) before `createActivityForTenant` (`:331-338`).
- **Scenarios:** Plivo's hangup and recording callbacks for one call arrive together: both read a non-terminal row and both fire the call-outcome automations (two follow-up tasks/SMS). If activity creation fails after the claim, the marker stays and no later callback will ever create the call's activity.
- **Fix:** `select … for update` (or a conditional update `where status not in (terminal)` returning the old status) to decide transitions; set the claim and create the activity in one transaction.
- **Effort:** S.

### BE-34 · Medium · Outgoing webhooks give receivers no way to de-duplicate retries
- **Evidence:** `webhook-outbox.ts:68-95` inserts outbox rows without an `idempotencyKey` (the unique column exists: base schema `WebhookOutbox_tenantId_idempotencyKey_key`); headers sent are timestamp/event/signature only (`:151-152`). Final-failure notice goes to the oldest user of the tenant, active or not (`:178-187`).
- **Scenario:** a receiver times out after processing (we retry on timeout) and creates the student record twice. The failure alert goes to a deactivated founder account.
- **Fix:** send `x-webhook-id: <outbox id>` (stable across retries) and document it; notify admins/integration owners.
- **Effort:** S.

### BE-35 · Medium · Public API v1 returns the app's internal list shape, so app changes break integrations
- **Evidence:** `src/app/api/v1/leads/route.ts:7-21` returns `listLeadsForTenant(...)` as-is — the same object the app list uses (`leads-postgres.ts:409-428`: predictive score map, NBA count, next task, owner name, `isComplete`, custom fields). GET builds the actor as `{ id: apiKey.id, tenantId }` while POST uses `buildApiKeyWriteActor` (`:16` vs `:37`). No version negotiation beyond the `/v1` path.
- **Scenario:** a UI change to the lead list (a renamed field, a new masked column, a changed `meta`) changes what customers' integrations receive with no notice; record-access rules for API keys follow whatever `buildLeadWhere` does with an id that isn't a user.
- **Fix:** a dedicated, documented v1 DTO per resource with its own mapper and contract tests; one actor model for API keys.
- **Effort:** M.

### BE-36 · Medium · About 39 "check, then insert" sites race under concurrency
- **Evidence (heuristic scan: `queryOne(select…)` followed within 25 lines by `insert` with no `on conflict`/`for update`):** 39 sites in `src/lib`; read and confirmed: `marketplace-events.ts:86-115` (`upsertAppHealth`, `incrementAppUsage` daily counter), `marketplace-sync.ts:158-168`, `automations-postgres.ts:35-58` (`getObjectId` creates the tenant's `ObjectDefinition` on first use, called on lead/opportunity creation). The code base already uses `on conflict` in 78 places, so the fix pattern is established.
- **Scenario:** two deliveries for the same app on the same day both find no usage row and insert two; usage/billing counts split across rows (or one fails on a unique index and the delivery is marked failed). Two first records in a new workspace create two object definitions.
- **Fix:** `insert … on conflict (…) do update` with unique indexes on the natural keys.
- **Effort:** S.

### BE-37 · Medium · Monthly message counter is a single hot row updated inside callers' transactions
- **Evidence:** `src/lib/server/usage-limits.ts:170-185` — `insert … on conflict ("tenantId", metric, period) do update set count = count + 1` on one row per tenant per month, with the caller's `client`.
- **Scenario:** a campaign launch, automations and manual sends for the same tenant serialise on this row for the length of each caller's transaction (automations hold theirs across HTTP calls, BE-5). Throughput of sends for one tenant is bounded by lock hand-off; lock waits show up as random slowness.
- **Fix:** reserve in batches (e.g. +200 per launch batch), or keep the counter in Redis and reconcile, or take the counter update out of long transactions.
- **Effort:** S.

### BE-38 · Medium · Server code structure: giant modules, cycles, weak types, and repositories calling back into services
- **Evidence (measured):** 14 files over 1,000 lines in `src/lib/server` + `src/lib/repositories` (largest: `inbuilt-reports.ts` 4,469; `crm.ts` 2,785; `self-learning-scoring.ts` 2,160; `automations-postgres.ts` 1,735; `marketplace-postgres.ts` 1,685; `communications.ts` 1,483). `crm.ts`: 122 exports, ~70 one-line pass-throughs to `pg*` modules, imported by 129 files. 26 of 38 repositories import from `@/lib/server/*` (the "lower" layer depends on the "upper" one); 82 `await import("@/lib/…")` calls inside `src/lib`, most commented as circular-import workarounds (e.g. `automations-postgres.ts:880-884`, `communications.ts:1137-1138`). 1,838 `any` annotations/casts in server+repositories. 12 route files run SQL directly (e.g. `api/notifications/route.ts:28-33`). 10.1% of `src/lib/server` lines are comments, with 152 "gap checklist", 210 "WP nn", 68 "Fnn fix", 120 "decision N", 65 "round-2 plan", 64 "wave X" references (prior Q3).
- **Why it matters for reliability:** BE-1/BE-3/BE-2/BE-4 all live in `automations-postgres.ts`, where one 600-line `if` chain mixes SQL, HTTP and business rules for six modules; a missing branch (BE-4) or an unsafe write (BE-1) is invisible in review. Cycles force dynamic imports, which hide dependency direction and make transactions hard to thread (BE-2).
- **Fix (incremental):** split `automations-postgres.ts` into a step registry (one handler per type, each with tests) and a runner; split `inbuilt-reports.ts` by report family; delete `crm.ts` pass-throughs as files are touched; one-direction rule (routes → services → repositories → db) enforced with an ESLint `import/no-restricted-paths` rule; comment clean-up per Q3.
- **Effort:** L (spread over waves).

### BE-39 · Low · Scheduled reports run on UTC days with no time of day; they render "all time" data
- **Evidence:** `src/lib/repositories/report-schedules-postgres.ts:289-305` — `computeNextRun` uses `getUTCDay/setUTCDate`, no workspace time zone, no hour setting; the run time is whatever time the schedule was created. `renderScheduledReport` (`:307-319`) calls report functions with no filters, i.e. every record (BE-7) in the worker.
- **Scenario:** an IST school sets "weekly on Monday" at 02:00 IST (Sunday 20:30 UTC) → it is delivered Tuesday 02:00 IST. A weekly rep-performance schedule for a 500K-lead tenant pages through every lead in the heavy queue each week.
- **Fix:** store a local time and time zone per schedule, compute in the workspace zone; give scheduled runs the report's default date range.
- **Effort:** S.

### BE-40 · Low · Import resume re-runs up to 24 rows; progress write grows quadratically
- **Evidence:** `crm.ts:1912-1950` — checkpoint every 25 rows; on takeover, rows after the last checkpoint are processed again (duplicates when `duplicateMode = CREATE`, double updates otherwise); each checkpoint rewrites the whole `errors` array into `progress` jsonb.
- **Fix:** checkpoint after every row's commit (cheap single-row update) or record a per-row marker; cap stored errors (first 1,000 + count).
- **Effort:** S.

### BE-41 · Low · Every lead/opportunity write rewrites all of the tenant's report-refresh rows
- **Evidence:** `src/lib/repositories/report-rollups-postgres.ts:344-350` — `update "ReportRefreshState" set status = 'STALE' … where "tenantId" = $2 and status <> 'REFRESHING'` (rows already STALE are rewritten too); called after every lead update (`leads-postgres.ts:691`) and create.
- **Scenario:** a 50K-row import or a campaign's activity logging issues 50K updates of the same rows: dead tuples, row-lock waits between concurrent writers of the same tenant, autovacuum churn.
- **Fix:** add `and status <> 'STALE'`, or debounce invalidation (one per tenant per N seconds via Redis).
- **Effort:** S.

### BE-42 · Low · Locale and currency assumptions on the server
- **Evidence:** reminder text uses server `toLocaleString()` (`tasks-postgres.ts:971`); PDF reports print "Generated …" with server `toLocaleString()` (`src/lib/server/report-pdf.tsx:39, 83, 150, 162, 202`); approval inbox hard-codes `₹` (`src/lib/server/approval-inbox.ts:57`); opportunities have `amount numeric(15,2)` with no currency (base schema `Opportunity`), and only catalogue/applications/AI tables have a currency column (migrations 0083, 0085, 0100, 0101).
- **Scenario:** an Indian user's reminder says "due 12/3/2026, 4:30:00 AM" (UTC, US format) for a 10:00 IST task; a non-Indian SMB customer sees rupee symbols on commissions.
- **Fix:** one server formatter taking the workspace zone/locale/currency (`src/lib/server/date-format.ts` already has the zone part); a workspace currency setting.
- **Effort:** S.

### BE-43 · Low · Small reliability items
- `api-keys-postgres.ts:306` — `update "ApiKey" set "lastUsedAt"` on every API request (row-lock contention on one row under parallel integration traffic). Throttle to once a minute.
- `src/lib/server/job-fairness.ts:95, 118-120, 149-180` — per-tenant heavy-job counter TTL is 15 min; an export running longer loses its slot count and the decrement then drives it negative, so a tenant can run more than the cap.
- `webhook-outbox.ts:178` / `telephony-webhook.ts:256-262` — "oldest user of the tenant" used as the actor/recipient; a defined system user is still missing (prior B21 partly).
- `migrations/0017_export_requests_and_queue_notifications.sql:73-90` — every `Notification` insert fires `pg_notify` with the whole row as JSON; Postgres rejects payloads over 8,000 bytes, which fails the insert and, inside a transaction (e.g. export completion, `src/lib/server/exports.ts` completion transaction inserts the notification), rolls back the surrounding work. Send only the id in the payload.
- `src/lib/server/realtime-notifications.ts` — on a LISTEN connection error the shared client is dropped but neither released nor re-established for existing subscribers; open SSE streams go silent until a new subscriber connects.
- Cron routes take `?limit=` without an upper bound (`src/app/api/communications/process-due/route.ts:12-13`).

### BE-44 · Low · No caching of per-tenant configuration on hot paths
- **Evidence:** `isModuleEnabledForTenant` (`src/lib/server/module-entitlements.ts:45-53`) and `getTenantTimeZone` (`src/lib/server/date-format.ts:91-98`, reads the whole `featureFlags` jsonb) query Postgres on every call; they are called per message, per automation event, per webhook delivery, per record in several loops (e.g. `cases-postgres.ts:811, 831`; `webhook-outbox.ts:68-95`). Only `voice-bot-sessions.ts` keeps an in-process cache.
- **Impact at target scale:** a 50K campaign adds ~100K+ trivially cacheable queries; not a failure on its own, but it multiplies BE-6's per-message cost.
- **Fix:** a small TTL cache (30–60 s) per process for module status, feature flags, time zone, lead statuses and custom-field definitions, invalidated on change via the existing NOTIFY channel.
- **Effort:** S.

---

## API layer metrics (B7/B8/B9) — measured 2026-12-03

| Metric | Value | Method |
|---|---|---|
| API route files | 663 | `find src/app/api -name route.ts` |
| Routes with their own `try {` | 609 | `/usr/bin/grep -rl 'try {' --include=route.ts src/app/api` |
| Routes using a shared wrapper | 0 | grep for `withRoute|handleRoute|apiHandler|withApi|routeHandler(` |
| `error.message === "…"` comparisons in routes | 1,475 | `grep -rho 'message === "'` |
| `await request.json()` calls | 315 (+12 `text()`, 1 `formData()`) | grep |
| Routes reading a JSON body with no schema/parse call | 305 | per-file check for `zod`/`safeParse`/`.parse(` |
| Routes importing zod | 0 | grep |
| Library files importing zod | 5 (`duplicate-rules.ts, ai-assistant.ts, voice-bot-sessions.ts, create-records.ts, voice-bot-config.ts`) | grep |
| Module-off responses mapped to 400 vs 403 in routes | 72 `badRequest` vs 65 `forbidden` | `grep -A2 FEATURE_DISABLED|MODULE_DISABLED|ModuleAccessError` |
| Swallowed promise errors `.catch(() => undefined|null|{}|[]|false|0|"")` | 531 | `grep -rhoE` over `src/lib src/app/api scripts/worker.ts` |
| …of which audit-log writes | 110 | grep `AuditLog(` lines with `catch(() => undefined)` |
| `runAutomationsForEvent(` call sites (almost all fire-and-forget) | 39 | grep |
| swallowed `enqueueWebhookEvent`/`enqueueAppEvent` | 17 | grep |
| swallowed statements on a transaction client (silent rollback risk, BE-12) | ≥6 | awk scan for `(client|tx)).catch` |
| DB error codes mapped to HTTP (23505/23503/22P02/57014) | 19 hits in 9 files | grep; `serverError` (`src/lib/server/http.ts:196-286`) maps none of them, so a unique violation, bad uuid or statement timeout is a 500 + Sentry event |

## Query-layer and worker metrics (measured 2026-12-03)

| Metric | Value | Method |
|---|---|---|
| Tables (base schema + migrations) | 268; 261 with `tenantId` | regex over `create table` |
| Tables with `tenantId` but no FK to `Tenant` | 19 | FK parse (list in BE-26) |
| Tenant FKs without `ON DELETE CASCADE` | 146 of 242 | FK parse |
| Tables whose `tenantId` is nullable at creation and never set NOT NULL | 27 (incl. `LeadList`, `LeadListMember`, `Notification`, `Team`, `TeamMember`, `TelephonyCallLog`, `IntegrationSetting`) | regex; no `alter column "tenantId" set not null` anywhere |
| Tables with uuid ids (rest text) | 7 | regex (prior B17) |
| Tables never referenced from `src/` or non-smoke `scripts/` | 22 (e.g. `ActivityReminder, ApplicationDecision, ApplicationOffer, ApplicationPaymentMilestone, AutomationOutbox, CalculatedFieldDefinition, CatalogVersion, DomainEventOutbox, Enrollment, FieldDefinitionVersion, FieldDependencyRule, FieldGroup, FieldPermissionV2, FieldValidationRule, GDPRRequest, LayoutDefinition, ObjectPermission, ObjectRelationship, PlanUpgradeHistory, RecordVisibilityRule, ReportingOutbox, SearchOutbox`) | quoted-identifier search |
| Migrations with `create index concurrently` | 0 | grep |
| Duplicate migration numbers | `0015` ×2 | `ls migrations` |
| `select *` in server code | 56 | grep |
| OFFSET paging sites | 11 (+ `readAllPages` loop, BE-7) | grep |
| `count(*)` queries | 213 | grep |
| Unbounded `select` on large tables (no `limit`/aggregate) | 49 candidates (e.g. `inbuilt-reports.ts:1618` AutomationExecution with `executionLog`, `:3393` AuditLog, `crm.ts:441` record history, `dedupe-postgres.ts:225` BE-8) | template-literal scan |
| `for … of` loops with an awaited query inside (N+1 candidates) | 90 | scan |
| `withTransaction` call sites | 54 (vs 305 `*AsSystem` + several thousand plain `query/execute`) | grep |
| Check-then-insert without `on conflict` | 39 candidates (BE-36); `on conflict` used 78× | scan |
| Worker concurrency vs DB pool | 15 concurrent jobs (5/5/3/2) vs pool 10 | `job-registry.ts`, `pool.ts:31` |
| Recurring jobs | 37 recurring + 4 on-demand in the registry; 8 cron HTTP routes duplicate worker processors | `worker.ts:77-121`, grep `cron-auth` |
| Platform send throughput | 50 messages + 25 webhooks per minute (sequential) | `worker.ts:79-80` |

## Duplication inventory

| # | What | Copies | Examples | Risk |
|---|---|---|---|---|
| D1 | Record creation paths that bypass the repository | Lead ×2, Opportunity ×3 | `leads-postgres.ts:529` vs `forms-postgres.ts:614`; `opportunities-postgres.ts:575` vs `forms-postgres.ts:821` vs `automations-postgres.ts:450` | side effects differ (BE-2); automation-created opportunities get no stage, owner, audit, webhook |
| D2 | Email/phone normalisation and matching | 3 phone normalisers, 2 email normalisers, 6 matching rules | BE-27 | duplicates, wrong matches |
| D3 | SMTP sending | 2 | `system-email.ts` (nodemailer) vs `communications.ts:1066-1132` (hand-rolled) | BE-13 |
| D4 | Signed outbound HTTP delivery (timeout + SSRF guard + HMAC + fetch) | 6 | `webhook-outbox.ts:97-190, 262-290`, `marketplace-events.ts:151`, `marketplace-sync.ts:139-156`, `marketplace-diagnostics.ts:46`; *un*guarded variants `automations-postgres.ts:862`, `communications.ts:1052`, `crm.ts:2403` | the unguarded copies lack timeout/SSRF (BE-5, BE-9) |
| D5 | Claim/lease mechanisms for background work | 7 variants | CAS+lease (`communications.ts:1284`, `webhook-outbox.ts:226`), attempts-lease (`crm.ts:1881`, exports), jsonb lease (`marketing-communications.ts:452`), advisory lock (`automations-postgres.ts:1680`), `nextRunAt` claim (`report-schedules-postgres.ts:183`), none (task reminders, case SLA, app syncs) | BE-3, BE-9, BE-16 |
| D6 | Redis connection setup | 4 `redisConnection()` + 4 `new Redis(` | `worker.ts:155`, `job-queue.ts:22`, `job-fairness.ts:57`, `rate-limit.ts`, `system-health.ts` | inconsistent retry/offline settings (BE-22) |
| D7 | Audit-log writers | 6 implementations | `crm.ts`, `leads-postgres.ts:225-252`, `opportunities-postgres.ts`, `activities-postgres.ts`, `automations-postgres.ts:61`, `forms-postgres.ts` (`createFormAuditLog`) | anomaly flagging and metadata applied in some only |
| D8 | Local `TenantUser`/user types | 92 files | `type TenantUser =` per module | shape drift (prior B21/F3) |
| D9 | `tenantWhere`/`tenantClause` helpers | 10 | per repository | |
| D10 | "Oldest user of the tenant" as actor/recipient | 12 files | `webhook-outbox.ts:178`, `telephony-webhook.ts:261`, `marketplace-sync.ts:220`, `abuse-alerts.ts`, `catalog-postgres.ts` … | alerts to inactive users, wrong attribution |
| D11 | Time-zone helpers / hour windows | 3 `parseTimeOfDay`, 2 zoned-parts implementations, 2 server-clock window checks | `date-format.ts:35-75` vs `automations-postgres.ts:183-205`; `telephony-webhook.ts:41`, `agent-availability.ts:32` | BE-11 |
| D12 | Plivo REST calls with hand-built Basic auth | 7 sites in 4 files | `plivo.ts:228, 417`, `voice-bot-calls.ts:363, 452, 522`, `voice-bots.ts:386`, `api/integrations/telephony/plivo/test/route.ts:20` | one has no timeout handling difference; retries/limits differ |
| D13 | Error → HTTP mapping | 1,475 `message ===` checks in routes + 4 mappers | `http.ts:196-286`, `automation-route-errors.ts`, `form-route-errors.ts`, `stage-errors.ts` | same error, different status (B8) |
| D14 | Cron routes duplicating worker jobs | 8 | `api/communications/process-due`, `api/automation-v2/process-due`, `api/reports/schedules/process-due` … | extra concurrent executors (BE-3), unbounded `limit` query param |
| D15 | Duplicate detection | 5 | import (`crm.ts:1635`), forms (`forms-postgres.ts:604`), dedupe rules (`dedupe-postgres.ts`), `duplicate-rules.ts`, data-quality report (`inbuilt-reports.ts:3363-3371`) | different answers to "is this a duplicate" |
| D16 | Usage/health counters with check-then-insert | ≥4 | `marketplace-events.ts:86-115`, `marketplace-sync.ts:158` | BE-36 |

## Dead code (systematic sample)

Method: every `export function|const` in `src/lib/server/*.ts` and `src/lib/repositories/*.ts` (1,636 exports) checked for a word-boundary reference in any other file under `src/`, `scripts/`, `tests/` or inside its own file. Full list: `out/be-dead-exports.txt` next to this report.
- **23 never referenced anywhere**, e.g. `report-scope.ts: hasReportFilters, timeZoneBucketSql`; `job-queue.ts: getRealtimeCrmQueue, getMlCrmQueue, getOperationalCrmQueue` + 4 queue-name constants; `inbuilt-reports.ts: getCaseAnalyticsSnapshotForTenant`; `sessions.ts: listLoginHistoryForUser`; `next-best-action.ts: getDecisionLogForRecord`; `marketing-journeys.ts: listAttributionTouchesForRecord`; `case-survey-postgres.ts: listCaseSurveyResponsesForTenant`; `knowledge-base-postgres.ts: getKnowledgeBaseArticleFeedbackSummary`.
- **12 referenced only by tests/smoke scripts** — including the three that should be live (BE-4): `commission.ts: calculateAndRecordCommissionForOpportunity`, `gamification.ts: awardPointsForEvent`, `badges.ts: evaluateBadgesForEvent`; plus `telephony-webhook.ts: listTelephonyWebhookEventsForTenant`, `partner-change-requests.ts: listPendingPartnerChangeRequestsForTenant`.
- **22 unused tables** (metrics table above).



## Prior findings status

| ID | Status | Evidence |
|---|---|---|
| B1 | PARTLY | Counts moved to SQL; per-record reports now read all rows via OFFSET into memory — BE-7 |
| B2 | STILL OPEN | `worker.ts:79-80`; BE-6 |
| B3 | PARTLY | `migrations/0137_wave1_indexes.sql` added indexes; queue/Activity/search gaps — BE-20 |
| B7 | STILL OPEN | 531 swallowed (was 523) — metrics above |
| B8 | STILL OPEN | 609/663 own try/catch, 0 wrappers, 1,475 message comparisons |
| B9 | STILL OPEN | 305 of 315 JSON-body routes unvalidated; zod in 0 routes |
| B14 | PARTLY | `housekeeping.ts` exists; coverage/throughput gaps *(details pending)* |
| B16 | PARTLY | registry-driven, no tick retries (`worker.ts:77-121, 170-184`); timeouts don't cancel, overlapping ticks — BE-19 |
| B17 | STILL OPEN | 7 uuid-id tables (`IntegrationSetting, LeadList, LeadListMember, PermissionTemplate, Team, TeamMember, TelephonyCallLog`); `Team.tenantId` nullable |
| B18 | STILL OPEN | no concurrent index builds; BE-21 |
| B20 | STILL OPEN | audit list `limit 200`, no paging, full before/after (`crm.ts:560-568`); record history unbounded (`crm.ts:440-446`) |
| B4 | PARTLY | leases + recovery exist (`crm.ts:1880-1950`, `transfer-recovery.ts`); QUEUED rows whose enqueue failed are never recovered, rows still one jsonb value — BE-29 |
| B19 | PARTLY | reports bucket in the workspace zone (`inbuilt-reports.ts:1013, 1030, 1173`, `crm.ts:908-910`), but period comparison and grain ranges use the server clock (`inbuilt-reports.ts:1374-1379, 3320-3341`), calling quiet hours/agent hours use UTC — BE-11, schedules UTC — BE-39 |
| B5 | FIXED | `admin-modules.ts:589-635` batches of 1,000 with one `unnest` update per batch |
| B10 | PARTLY | duplicate field-permission code gone (`crm.ts` now imports `field-permissions.ts:24`); file still 2,785 lines, 122 exports, ~70 pure pass-throughs to `pg*` modules, imported by 129 files |
| B11 | FIXED (claim) / PARTLY | claim-then-send (`report-schedules-postgres.ts:179-187`); but UTC-only schedule maths — BE-39 |
| B12 | STILL OPEN | `privacy-postgres.ts:179-270` — BE-25 |
| B13 | FIXED | lead-list counts are plain `count(*)` (`lead-lists-postgres.ts:205, 223-224`) |
| B15 | STILL OPEN | `api/tasks/route.ts:34-39` (array vs `{data, meta}` by `?page`), `api/notifications/route.ts:28-33` returns raw rows built with SQL in the route; 13 of 301 POST routes return 201 |
