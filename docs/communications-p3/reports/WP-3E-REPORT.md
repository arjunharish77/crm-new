# P3 WP-3E (scheduling): report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3E, §6.2 (time zones, recurrence, DST, materialisation, quiet hours), §6.3 (missed runs) and §7 M3-1 (the scheduler part); spec §14 ("one run per scheduled occurrence with unique idempotency key", "timezone-aware scheduling, missed-run/catchup policy (default do not send stale campaigns)"), §4 ("keep schedule timezone and DST policy explicitly"); T14 ("occurrence dedupe; missed run policy respected").

**Owner decision applied: P3-Q8.** A run may start up to 30 minutes late. Later than that it is skipped and the author is notified. A campaign can opt in to late sending, up to 24 hours. The DST rules below are documented and tested.

**State:**
- **Implemented and tested locally:** unit tests, plus a native check on a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes. The cluster was removed afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- No git write, no `npm install`, no AWS, VPS or Docker work, and **no new dependency**.
- **Jobs are not registered** (entries in §5).
- I did not touch: `communication-campaigns.ts` or any other existing file; the WP-J files; `apps/**`; `packages/**`; `job-registry.ts`; `scripts/worker.ts`; the audience, reputation and approval modules; LEDGER; HANDOFF. **No pre-existing file was changed.**

**Nothing sends:**
- The job only writes `MarketingCampaignRun` rows in state **DUE** (or SKIPPED) and moves `nextOccurrenceAt` forward.
- The campaign stays SCHEDULED. Launch is still refused with `EXECUTION_NOT_AVAILABLE`, re-checked on PG16 while a DUE run existed.
- Nothing writes recipient rows, outbox rows or send intents. The unit test checks every statement; the PG16 check finds 0 rows in recipients and outbox.

## 1. Design

### Schedule model (`src/lib/communication-campaigns/schedule.ts`, pure, browser-safe)

It uses the existing `MarketingCampaign` columns and the approved version's frozen `content.schedule` plus `content.quietHours`. The job always reads the **approved version**, never the editable row.

| Field | Meaning |
|---|---|
| `scheduleTimezone` | IANA zone for the schedule's wall-clock times. If null, the job uses the workspace zone (`getTenantTimeZone`). |
| `scheduledAt` | One-time schedule: an absolute instant. The UI turns a local date and time into this instant with `localDateTimeToInstant`, which applies the same DST rules. |
| `recurrence` | Recurring schedule, in the RRULE subset below. `scheduledAt` must then be null; the database enforces this. |
| `missedRunPolicy` | `{ lateSend: boolean, lateSendMaxMinutes?: 1..1440 }`. A missing value means no late sending. |
| `quietHours` | The existing column, with the B10 meaning: on unless `enabled === false`; the column default is 21:00–09:00; the window `[start, end)` may cross midnight. It uses the **workspace** zone, as B10 does and as P3_PLAN §6.2 says, unless `quietHours.timezone` names another zone. |

**RRULE subset** (P3-E6). `recurrenceToRRule` renders it as RFC 5545 text.

| Field | RFC 5545 | Rules |
|---|---|---|
| `freq` | FREQ | DAILY, WEEKLY or MONTHLY |
| `interval` | INTERVAL | 1–99; default 1 |
| `time` | BYHOUR + BYMINUTE | `"HH:MM"`, one time per day |
| `byWeekday` | BYDAY (no ordinals; WKST=MO) | WEEKLY only, and required there: MO–SU, unique |
| `byMonthDay` | BYMONTHDAY | MONTHLY only, and required there: 1–31, or −1 for the last day |
| `startDate` | DTSTART;TZID= | `"YYYY-MM-DD"` |
| `until` | UNTIL | inclusive local date |
| `count` | COUNT | 1–1000; can't be combined with `until` |

- **Not supported:** YEARLY, sub-daily frequencies, several times a day, BYSETPOS, ordinal BYDAY, BYWEEKNO, BYYEARDAY, EXDATE and RDATE.
- **One deliberate difference from RFC 5545** (P3_PLAN §6.2): a monthly day that doesn't exist in a month, such as the 31st in April, runs on that month's **last day**. RFC 5545 would skip it.
- COUNT counts every occurrence, including skipped and superseded ones.

### DST rules (`zoned-time.ts`, tested in New York, London and Kolkata)

- **Nonexistent local time** (spring-forward gap) runs at the **next valid minute**. Every time inside the gap maps to the end of the gap: New York 14 March 2027, 02:00–02:59, becomes 03:00 EDT; London 28 March, 01:30, becomes 02:00 BST. Recorded as `GAP_NEXT_VALID_MINUTE`.
- **Ambiguous local time** (fall-back overlap) runs **once, at the first instance**: New York 7 November, 01:30, runs at 05:30Z (EDT), not at 06:30Z. Recorded as `AMBIGUOUS_FIRST`. A recurrence produces one occurrence per local date, so the repeated hour can never run twice.
- Asia/Kolkata never adjusts.
- A wall-clock schedule keeps its local time across a change, so the UTC instant moves by an hour.
- Quiet-hour window ends use the same rules.
- The adjustment is stored on the run (`reasons.dstAdjustment`) and shown in the calendar.

### Missed-run policy (P3-Q8)

`decideOccurrence(at, now, policy)` decides each occurrence. Boundaries are inclusive.

| How late | Result |
|---|---|
| Up to 30:00 | `DUE` / `ON_TIME` |
| Later, no late sending | `SKIPPED` / `MISSED_AFTER_GRACE` |
| Later, late sending on, inside its window | `DUE` / `LATE_SEND` |
| Later than the late-send window | `SKIPPED` / `MISSED_AFTER_LATE_SEND_WINDOW` |

- The late-send window is `lateSendMaxMinutes`, default 1440, capped at 24 h, and never shorter than the 30-minute grace.
- **After an outage**, only the **latest** past occurrence of a recurring campaign is materialised. The earlier ones are counted on that run as `reasons.supersededOccurrences` and never sent, so there is no burst of old runs (P3_PLAN §6.3). The schedule then continues with the next future occurrence.

### Materialisation job (`src/lib/server/communication-campaign-schedule.ts`: `materializeDueCampaignOccurrences`)

1. **Discovery** on the owner pool, ids only: engine campaigns in SCHEDULED with `nextOccurrenceAt <= now`, in ACTIVE workspaces, ordered by time, at most 100 per call (0186 partial index).
2. **Per campaign, one workspace transaction**, which uses the restricted login when `ENFORCE_TENANT_RLS=true`. The worker never borrows a person's identity.
   - The row is taken `FOR UPDATE SKIP LOCKED` and its state is checked again.
   - The approved version's schedule is parsed, and `planDueOccurrence` picks the occurrence and its status.
3. **The run is inserted** with:
   - `occurrenceKey` = the scheduled UTC instant (ISO 8601);
   - `idempotencyKey` = `occ:<campaignId>:<occurrenceKey>`;
   - `ON CONFLICT ("campaignId","occurrenceKey") DO NOTHING`.
   `nextOccurrenceAt` is then moved forward in the **same transaction**, by compare-and-swap on the value the claim read.
4. **Two schedulers, or a restart that lost the advance, can't create a second run.** A conflict creates nothing, sends no second notice and writes no second audit row.
5. **Run contents:** `kind` (ONE_TIME or RECURRING); `versionId` (the approved version); `scheduledFor`; `statusReason`; `executionOwnerId` (the submitter, else the author); `releaseAt`; and `reasons`. `releaseAt` is the end of quiet hours if the start falls inside them, otherwise the time the run was created. `reasons` holds how late the run was, superseded occurrences, the grace, the late-send window, the DST adjustment, the zone, the local time and whether quiet hours delayed the start.
6. **A newly SKIPPED run**, in the same transaction:
   - **notifies the author** through `createUserNotification(…, tx)`, category MARKETING, with a plain message naming the local time and zone;
   - writes the audit row `COMM_CAMPAIGN_OCCURRENCE_SKIPPED` (DUE runs get `…_DUE`). The author is the stand-in user, and `changeSource` is CAMPAIGN.
7. **If the `COMMUNICATIONS_EMAIL_CAMPAIGNS` key or the MARKETING module is off at the occurrence**, the occurrence is SKIPPED with `FEATURE_DISABLED` or `MODULE_DISABLED` and the author is told. A switched-off workspace never runs old occurrences later, and never blocks the scheduler's queue.
8. **An approved schedule that can't be read** is SKIPPED with `SCHEDULE_INVALID`, and the schedule ends.
9. **Failures are isolated** per campaign. The log carries ids and the error class only, through `logEvent`, so the redaction guard is clean.

### Quiet hours

An occurrence inside quiet hours is still materialised on time, so the grace counts from the scheduled time. Its `releaseAt` is the end of the window, and WP-3F must release nothing before it. Submit validation gives a non-blocking warning, `SCHEDULE_IN_QUIET_HOURS`.

### Calendar API: `GET /api/communications/campaigns/calendar?from=&to=`

- **Window:** `from` and `to` are ISO 8601 instants with an offset. The default is now to now + 31 days; the maximum is 92 days. A static segment beside `[id]` takes precedence.
- **Access** is the same as reading a campaign:
  - `requireInternalUser`, so partners get 403;
  - feature keys and either campaign right (Manage or Approve) through the WP-A registry;
  - MARKETING on;
  - the workspace comes only from the session;
  - every answer is `no-store`.
- **Contents:**
  - **runs** already created in the window (`source: "RUN"`, with status and reason);
  - **projected** occurrences of SCHEDULED campaigns from their approved versions (`source: "SCHEDULED"`, from `nextOccurrenceAt` onward), with duplicates against runs removed.
- Each entry carries the time in the schedule's zone and in the workspace's zone, the DST adjustment, the quiet-hours release time, and the grace in minutes.
- **Limits:** 200 entries per campaign and 2,000 in total, with a `truncated` flag.

### Submit-time helpers for WP-3A (exported, not wired; see §4)

- `validateSchedule` returns errors `SCHEDULE_IN_PAST`, `RECURRENCE_NO_FUTURE_OCCURRENCE` and `*_INVALID`, warnings `SCHEDULE_IN_QUIET_HOURS` and `SCHEDULE_DST_ADJUSTED`, and the first occurrence.
- Also exported: `firstOccurrenceAfter`, `recurrenceSchema`, `missedRunPolicySchema`, `quietHoursSchema` and `localDateTimeToInstant`.

## 2. Migration 0190 (`migrations/0190_communication_campaign_scheduling.sql`)

The changes are additive and idempotent, and run in one transaction (`lock_timeout` 5 s, `statement_timeout` 60 s). They work as the non-superuser, non-BYPASSRLS owner. **There is no new table**, so **nothing was added to the append-only hardening lists**: `db-migrate-local.js`, `harden-db-roles.sql`, `check-db-roles.sql` and `db-restricted-login-smoke.ts` are unchanged.

**`MarketingCampaignRun`:**
- status **DUE** added;
- `releaseAt` column;
- `MarketingCampaignRun_schedule_shape`: a DUE run has `scheduledFor`, `releaseAt` and a reason; a SKIPPED run has a reason;
- indexes `MarketingCampaignRun_due_idx` (`releaseAt` where DUE, for WP-3F) and `MarketingCampaignRun_calendar_idx` (`tenantId`, `scheduledFor`);
- trigger `marketing_campaign_run_guard`:
  - a ONE_TIME or RECURRING run can only be inserted for an **engine** campaign, and only for its **approved** version (`CAMPAIGN_RUN_ENGINE_REQUIRED`, `CAMPAIGN_RUN_VERSION_NOT_APPROVED`);
  - a run's identity never changes: tenant, campaign, version, kind, occurrence, idempotency key, scheduled instant and parent (`CAMPAIGN_RUN_IDENTITY_IMMUTABLE`).

**`MarketingCampaign`:**
- `MarketingCampaign_schedule_shape`, engine rows only: recurrence frequency DAILY, WEEKLY or MONTHLY, with `time` and `startDate` present and at most 4 KB; recurrence and `scheduledAt` never both set; `missedRunPolicy.lateSend` a boolean and `lateSendMaxMinutes` a number from 1 to 1440;
- AFTER trigger `marketing_campaign_cancel_due_runs`: when an engine campaign moves to DRAFT (approval dropped) or CANCELLED, its DUE runs become CANCELLED (`CAMPAIGN_REOPENED` or `CAMPAIGN_CANCELLED`) in the same statement. An old occurrence can never execute a superseded version.

**Functions and grants:**
- both functions are `SECURITY INVOKER` with a fixed `search_path`, no PUBLIC execute, and `ENABLE ALWAYS`;
- row security is unchanged (0186 `tenant_scope` on runs);
- grants are unchanged (new columns inherit the table's grants).

## 3. Checks run

Node came from the given `PATH`. Logs are in the scratchpad, in files named `p3e-*.log`.

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | Exit 2. **No error in WP-3E files.** The 8 remaining errors are in other agents' test files being edited now: `tests/comm-audience-service.test.ts` (WP-3D, 5) and `tests/comm-campaign-routes.test.ts` (WP-3A/3H, 3). An earlier run before those edits was exit 0. |
| eslint on the 7 new files | exit 0 |
| `npm run lint:crm` | Exit 1, **one error, not WP-3E's**: `src/lib/server/communication-audience-records.ts:88` (WP-3D, `no-assign-module-variable`). Nothing in WP-3E files. |
| `npm run env:check` | exit 0 (no new setting) |
| `tests/comm-campaign-schedule.test.ts` + `tests/comm-campaign-scheduler.test.ts` | **43/43 passed** |
| `tests/log-redaction-guard.test.ts` | Fails on **one finding, not WP-3E's**: `src/lib/server/communication-audience-expansion.ts:71` (WP-3D). No WP-3E file is flagged; the job logs through `logEvent`. |
| Migration-scanning and runner suites (`schema-governance`, `comm-wph-migration`, `check-migrations-applied`, `migration-upgrade`, `db-migrate-runner`), plus `comm-campaign-state` and `comm-campaign-version` | all passed |
| `scripts/comm-campaign-schedule-smoke.ts` on disposable PG16.14 | **PASS twice** (final version included); generated DB/role count after cleanup 0:0; no secret in the log |

**The disposable cluster:**
- location `…/scratchpad/p3e-pg`, binaries from `/opt/homebrew/opt/postgresql@16/bin`;
- port 55661, `listen_addresses=127.0.0.1`, `unix_socket_directories=''`, SCRAM, a generated superuser password in a scratch file;
- stopped and **deleted** afterwards, password file included.

The dev database was never used: every URL was explicit, and asserted to be loopback, the cluster's port and the generated database before each migration run.

**What the PG16 check proves:**

- **Migration:**
  - the chain below 0186 is bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql` and `db-migrate-local.js`, then hardened with `harden-db-roles.sql`;
  - **0186–0191 are then applied by the non-superuser owner** with `--upgrade`, as production will apply them (see P3E-F1 for why not before hardening);
  - `check-db-roles.sql` is still **HARDENED**;
  - a rerun skips 0190, and the file body runs again as the owner;
  - the trigger functions belong to the owner.
- **Database rules, as a NOBYPASSRLS runtime login with `app.tenant_id`:**
  - DUE and SKIPPED shapes; a closed status set; one run per occurrence;
  - **an unapproved version is refused**, and legacy campaigns are refused;
  - run identity can't change;
  - the schedule JSON shape (HOURLY refused; late send over 1440 or not a number refused; one-time plus recurring refused);
  - **back to DRAFT cancels the DUE run**;
  - row security: the other workspace sees no runs and can't write one;
  - the functions are hardened and the triggers ENABLE ALWAYS.
- **Scheduler and calendar, run twice:** once with `ENFORCE_TENANT_RLS=false` (owner pool) and once with `=true` (restricted pool; worker `current_user` asserted):
  - **within the grace**: one DUE run with the derived keys, and a `releaseAt` that follows the default quiet hours in the workspace zone. The campaign stays SCHEDULED and `nextOccurrenceAt` is cleared. **Launch is refused (`EXECUTION_NOT_AVAILABLE`) through the WP-3A service** while the DUE run exists;
  - **six concurrent materialisers** produce exactly **one** run, with one `due` across all results and no failure;
  - **the advance was lost on purpose** and six more raced on the unique key: no new run, no failure, and exactly one claim saw the existing row (`ON CONFLICT DO NOTHING`);
  - **31 minutes late**: SKIPPED / `MISSED_AFTER_GRACE` with `releaseAt` null; **one Notification row for the author (category MARKETING)** linked to the run; audit counts DUE 2 and SKIPPED 1; running again creates **no second notice**;
  - **recurring (daily 09:00 London) after an outage**: **one** run, for the latest occurrence, with `supersededOccurrences = 3` and the approved version; `nextOccurrenceAt` moved to the next future occurrence;
  - **calendar**: the Approve-only right can read it; runs and projected occurrences are merged with the local time (09:00); no right gives `FORBIDDEN`; **another workspace sees none of it**;
  - reopening (DRAFT in a workspace transaction of that mode's login) cancels the DUE run (`CAMPAIGN_REOPENED`);
  - **0 rows in recipients and outbox.**

**Smoke limits:**
- The scheduled campaigns are built in SQL through the same guard trigger, not through the WP-3A service. There are two reasons:
  1. the service still refuses recurrence (`RECURRENCE_NOT_AVAILABLE`);
  2. at the time of the run, `communication-campaigns.ts` was being changed by WP-3H: submit and every transition now read `CommunicationApprovalPolicy` / `CommunicationApprovalRequest` from **0193, which doesn't apply** (`check constraint "CommunicationApprovalRequest_level_check" already exists`). For the same reason the smoke world stops at 0191, which the current `comm-gates.ts` needs (it reads the 0191 sending state).
- The service launch refusal **did** run through `requestCampaignTransition`.

**Unit tests cover:**
- DST gaps and overlaps in New York and London, and none in Kolkata, by exact UTC instants;
- daily, weekly (intervals, mid-week start, alignment), monthly (31st, −1, leap years, intervals), count and until;
- strict next occurrence; superseded counts; the schema refusing everything outside the subset; the RFC 5545 rendering;
- grace and late-send boundaries;
- quiet hours: crossing midnight, lunch windows, a window ending inside a DST gap;
- the plan for one-time, outage, an end hint, quiet hours and a DST gap;
- for the job against an in-memory DB: keys, idempotency, skip with notice and audit, late send, feature or module off, an invalid schedule, not claimed, failure isolation with a clean log, a write whitelist, workspace scoping;
- the calendar merge, rights and bounds; route status codes and no-store.

## 4. Proposed changes for other packages (not made: off-limits)

### `src/lib/server/communication-campaigns.ts` and `schemas.ts` (WP-3A)

1. **Accept the schedule model.** Add `recurrence: recurrenceSchema.nullable()`, `missedRunPolicy: missedRunPolicySchema.nullable()` and `quietHours: quietHoursSchema` to `contentFields`, and map them in `contentColumns`. The version hash already covers them.
2. **Submit validation.** In `draftValidationErrors`, replace `RECURRENCE_NOT_AVAILABLE` and the one-time `SCHEDULE_IN_PAST` check with `validateSchedule({ scheduledAt, timezone: scheduleTimezone, recurrence, missedRunPolicy, quietHours }, await getTenantTimeZone(tenantId, tx), now).errors`. Return its `warnings` to the UI.
3. **Freeze the zone.** At submit, put `scheduleTimezone ?? <workspace zone>` into the version's `schedule.timezone`, so a later change to the workspace zone never moves occurrences. Until then the job falls back to the workspace zone at run time.
4. **Schedule and resume transitions.**
   - `stateOf` should parse the approved schedule. `setsFor('SCHEDULED')` should store `firstOccurrenceAfter(schedule, now)` instead of `scheduledAt`.
   - The pure guard's `SCHEDULE_REQUIRED` / `SCHEDULE_IN_PAST` checks should use the same value, so a recurring campaign with a future occurrence can be scheduled, and one with none can't.
   - Resume from PAUSED should recompute the next occurrence after now.
5. **A one-time campaign whose only occurrence was SKIPPED** stays SCHEDULED with `nextOccurrenceAt = null`, because the table has no SCHEDULED → terminal edge. Proposal: a system action `occurrence_skipped`, SCHEDULED → FAILED with `statusReason = OCCURRENCE_MISSED`, for one-time campaigns only. That needs one pair in `CAMPAIGN_TRANSITIONS` and in the 0186 trigger list, which the existing test keeps in step. Recurring campaigns stay SCHEDULED, and the last run's outcome closes them (WP-3F `run_completed`).
6. **Reopen "before any run started".** DUE runs are cancelled by 0190's trigger when the campaign goes to DRAFT. Once WP-3F exists, refuse reopen while any run is PENDING, EXPANDING or DISPATCHING.
7. **Export the read check** (`assertAccess(tx, user, "read")`). The calendar re-implements it from the same WP-A calls.
8. **Execution owner.** Runs record `submittedBy ?? createdBy`. If the owner wants "the person who scheduled", add a `scheduledBy` column set by the schedule transition.
9. **`lockVersion`.** Every advance by the scheduler bumps `lockVersion` (0186 trigger), so an editor left open gets `CAMPAIGN_VERSION_CONFLICT` after an occurrence. That's intended, but the UI (WP-3O) should reload quietly.

### For WP-3F

- Pick runs with `status = 'DUE' and "releaseAt" <= now()` (`MarketingCampaignRun_due_idx`) under a lease, then DUE → PENDING or EXPANDING.
- Before starting, check again:
  - the campaign is SCHEDULED or RUNNING;
  - `run.versionId = approvedVersionId`;
  - the run isn't stale (the same `decideOccurrence` against `scheduledFor`, using `releaseAt` for runs delayed by quiet hours);
  - quiet hours are applied again per chunk.
- Add the system action that moves SCHEDULED → RUNNING once execution is enabled.

### For WP-3H

Notification fallback: when the author is inactive, `createUserNotification` writes nothing (it filters to active recipients). Route skip notices through the notification rules to the campaign's admins as a fallback.

## 5. Job entries to add (not registered here)

**`src/lib/server/job-registry.ts`:**

```ts
  // Communications P3 WP-3E: one run per due scheduled email-campaign occurrence (DUE or SKIPPED); never sends.
  "communications.materializeCampaignOccurrences": {
    name: "communications.materializeCampaignOccurrences", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Creates one run per due scheduled email-campaign occurrence (unique occurrence key); skips occurrences more than 30 minutes late unless late send is on (at most 24 h) and notifies the author; never sends (Communications P3 WP-3E).",
  },
```

**`scripts/worker.ts`** (the import, and the `RECURRING_PROCESSORS` entry; add both together, because the worker checks that registry and processors match):

```ts
import { materializeDueCampaignOccurrences } from "@/lib/server/communication-campaign-schedule";
// ...
  "communications.materializeCampaignOccurrences": () => materializeDueCampaignOccurrences({ limit: 100 }),
```

A 60-second tick against a 30-minute grace leaves wide margin. The job is safe to run on several workers at once, as proved on PG16.

## 6. Findings

**P3E-F1 (important; outside WP-3E; for the coordinator and the hardening owner).** On a database **bootstrapped then hardened** (a fresh install), the owner role loses UPDATE and DELETE on its own append-only tables, so foreign-key checks into them fail.

- **Cause:** on the bootstrap path, `db-migrate-local.js grantAppRolePrivileges` runs `revoke update, delete, truncate on <append-only table> from <app>` while the app login still **owns** the tables. That strips the owner's own rights. `harden-db-roles.sql` then `reassign owned`s the tables to `crm_owner` with that reduced ACL. Seen on PG16: `MarketingCampaignVersion` had `crm_owner=arxt`.
- **Why it breaks FK checks:** they run as the referenced table's owner with `SELECT … FOR KEY SHARE`, which needs UPDATE. So every foreign-key check into `MarketingCampaignVersion` fails with `permission denied`:
  - `MarketingCampaign.currentVersionId` / `approvedVersionId` (**every campaign submit**);
  - `MarketingCampaignVariant.versionId`;
  - `MarketingCampaignRun.versionId`.
  The same is likely for any foreign key into the other append-only tables, such as WP-3D's audience definition.
- **Not affected:** production's upgrade path, where 0186 is applied by `crm_owner` after hardening; and local or CI databases whose app login is a superuser.
- **Proposed fix:**
  1. in `grantAppRolePrivileges`, skip that revoke when `pg_class.relowner` is the app role;
  2. in `harden-db-roles.sql`, after the ownership move, `grant select, insert, update, delete, truncate on <append-only table> to owner_name` (the immutability triggers still refuse changes);
  3. add a check to `check-db-roles.sql` that the owner holds UPDATE on its tables.

  I did not edit these shared files beyond what the task allowed. My smoke applies the P3 chain as the owner after hardening, like production, and says so.

**P3E-F2 (for the coordinator).**
- Migration **0193** (WP-3H) doesn't apply on top of 0186–0191 (`CommunicationApprovalRequest_level_check already exists`).
- The current `communication-campaigns.ts` already needs it on submit and on every transition (`closeApprovals`).
- WP-3D's files currently fail `lint:crm` and the redaction guard, and `tests/comm-audience-service.test.ts` / `tests/comm-campaign-routes.test.ts` fail tsc.

All of these are concurrent work in progress, not WP-3E code.

**P3-F1 (from WP-3A) is addressed for engine campaigns:** `nextOccurrenceAt` is now read, by the job. Legacy SCHEDULED campaigns still never start by themselves. That's by design (Q2: there are no legacy campaigns), so it is left as it is.

## 7. Files

All new; no pre-existing file was changed.

| File | What |
|---|---|
| `src/lib/communication-campaigns/zoned-time.ts` | Wall clock ↔ UTC with the DST rules; local calendar maths |
| `src/lib/communication-campaigns/schedule.ts` | Schedule model, RRULE subset, recurrence, quiet hours, missed-run policy, plan, validation, projection |
| `src/lib/server/communication-campaign-schedule.ts` | `materializeDueCampaignOccurrences` / `materializeCampaignOccurrence`, `getCampaignCalendar` |
| `src/app/api/communications/campaigns/calendar/route.ts` | `GET` calendar |
| `migrations/0190_communication_campaign_scheduling.sql` | §2 |
| `tests/comm-campaign-schedule.test.ts` | 29 pure tests |
| `tests/comm-campaign-scheduler.test.ts` | 14 job, calendar and route tests |
| `scripts/comm-campaign-schedule-smoke.ts` | The native PG16 check |
| `docs/communications-p3/reports/WP-3E-REPORT.md` | This report |

**Records:** HANDOFF, LEDGER, P0 PROGRESS and TRACEABILITY were not updated, by instruction. Suggested TRACEABILITY notes:
- D08: scheduling and recurrence, partial (no execution);
- T14: occurrence dedupe and the missed-run policy tested locally (unit and PG16); pause, cancel and recurring execution are still open (WP-3F).
