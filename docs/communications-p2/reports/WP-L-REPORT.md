# P2 WP-L: timeline, history modal, realtime and notifications (report)

**Date:** 14 December 2026. **Scope:** P2_PLAN §5 WP-L, §7.8, §8 (M2-7), §10 (D13, D14; T07, T09, T10, T27); spec §5 (activity index, keyset), §10 (events, activity behaviour, modal, realtime, notifications), §21; the WP-L list in the WP-J report §6 and the viewer contract in the WP-K report §3.

**State:**
- **Implemented locally and tested locally:** unit and route tests, plus a native check on a disposable PostgreSQL 16.14 cluster (127.0.0.1:55700, `unix_socket_directories=''`, data under the session scratchpad `wpl-pg`). The cluster, its password file and the migration trees were removed afterwards; the generated DB/role count after cleanup was 0:0.
- **Not** reviewed, committed, applied to the normal dev database, deployed or production-activated.
- No git write, no npm install, no AWS, VPS or Docker. **Nothing sends**: no provider, SMTP or SES is called anywhere in WP-L or its checks.
- Not touched: `apps/unnatividya`, P3 files, the WP-N agent's files, `apps/communications/**`, `packages/communication-contracts/**`, `job-registry.ts`, `scripts/worker.ts`, the LEDGER and HANDOFF.
- **Dark:** the timeline only acts on `CommunicationOutbox` rows with `dispatcher = 'COMM_SERVICE'`, which only exist when WP-J's intent path is used (every Communications feature key is off for every workspace). The new jobs are not registered (entries in §4).

## 1. What was built

### 1.1 Event projection into activities (`src/lib/server/comm-timeline.ts`)

**One rule set, `syncMessageTimeline(client, { tenantId, outboxId, providerEvent? })`,** run inside a transaction scoped to the message's workspace. It locks the outbox row first (`FOR NO KEY UPDATE`, the lock the projection and claim already take), then the activity row. It is idempotent: a second run with the same input changes nothing.

1. **Nested history**, new table `CommunicationMessageEvent` (§2):
   - one LIFECYCLE row per status the message reached (`QUEUED` always first, then `SENT` at `acceptedAt`, `FAILED`, `SUPPRESSED`, `CANCELLED`, `EXPIRED`, `UNKNOWN_ACCEPTANCE`; the outbox error code is kept as `detailCode`, never free text);
   - one PROVIDER row per projected provider event, keyed by the `comm.provider_event_inbox` id. Genuine repeats are kept (two deliveries are two rows); a replay of the same inbox row inserts nothing (T07).
2. **One primary activity per message** (system type Email) on its linked lead or opportunity, created on first sight. `createdAt` is the outbox's `createdAt` (the original send time, never moved). Its author follows the legacy rule: the sending user, else the record owner, else the workspace's first user. A workflow/API/campaign send gets a `createdSource` (AUTOMATION / API_KEY / CAMPAIGN). **No subject or body is copied**: WP-J keeps content only in the sealed snapshot.
3. **Outcome** follows the message's own state (`messageActivityOutcome`): QUEUED, SENDING (unknown acceptance), SENT, DELIVERED, BOUNCED, COMPLAINED, REJECTED, FAILED, SUPPRESSED, CANCELLED, NOT_SENT. Delivered is not replaced by a later open or click.
4. **Latest event and sort key** (`Activity.latestEventAt/Type`, `activitySortAt`): the latest *eligible* event (DELIVERY, BOUNCE, COMPLAINT, REJECT, RENDERING_FAILURE, OPEN, CLICK, lifecycle FAILED), by provider occurrence time, with a stable rank for ties. `activitySortAt = max(activity time, that event)`. Both are monotonic: an older event or a retry never moves a card back (computed from the whole history, and guarded with `greatest(...)` in the UPDATE).
5. **Realtime invalidation** queued in the same transaction (§1.4), only when something changed.
6. **Notification rules** in the same transaction (§1.5).

**Two writers:**
- **The projection hook.** `comm-projection.ts` `decideTenant` calls `projectTenantMessageEvent()` for every matched tenant event (the APPLIED path and the matched STATUS_CONFLICT / late-evidence path). It runs exactly once per inbox row, inside the projection's own transaction, **in a savepoint**: a timeline failure is logged (`comm_timeline_projection_failed`, code only) and rolled back to the savepoint, so state, credits and suppression always commit.
- **The sync job** `syncMessageTimelines()` (unregistered; §4). It catches every status change the CRM makes itself: it finds recently updated COMM_SERVICE rows whose current status has no LIFECYCLE row yet (new index `CommunicationOutbox_comm_updated_idx`). One short transaction per message. It also **backfills** provider events that the projection accepted for the message (PROJECTED, IGNORED_SIMULATOR, or matched STATUS_CONFLICT; never a context or recipient mismatch) but whose timeline row is missing. The backfill runs in its own savepoint because it reads `comm.*` (see §3).

**Open/click:** mapped and labelled as "observed", but P2 configuration sets have no tracking and `comm.provider_event_inbox` only allows SES delivery-side types, so none arrive yet.

### 1.2 Keyset feed (`src/lib/server/record-feed.ts`)
- Activities sort by `coalesce("activitySortAt", "createdAt")` (exported `ACTIVITY_SORT_KEY`), `id`. The cursor is `(sort key, id)` with microseconds. There is no OFFSET, so paging is stable under inserts. A card that moves above the cursor is returned by the realtime head refresh, not by older pages.
- Indexes: `Activity_lead_feed_sort_idx` and `Activity_opportunity_feed_sort_idx` on `(tenantId, leadId|opportunityId, sort key DESC, id DESC)` (spec §5).
- **No backfill was needed** (a deviation from E12's "batched backfill"). The expression treats NULL as `createdAt`, and the expression index covers it, so no activity row is rewritten.
- A WP-J email's card carries:
  - `message: { ref, latest, events (oldest first, at most 50), hasContent }`;
  - `sortAt` when an event moved it;
  - details: From (sender name and address), To (hidden when the lead's email field is hidden), Delivery status, Latest activity, Accepted for delivery, Sent by (entry point), Reason (for not-sent outcomes).
- The page carries `realtime.ref`, returned only after the record-visibility check.
- The feed still costs a fixed number of queries per page (+2: history and senders).

### 1.3 Sandboxed history modal
**Service:** `src/lib/server/comm-message-history.ts` `getMessageHistoryForUser`. **Route:** `GET /api/communications/messages/{messageRef}/history`, with `Cache-Control: no-store`.

**Permission:**
- The message must be in the viewer's own workspace and be a COMM_SERVICE email.
- A Tenant Admin (or a Super Admin inside the workspace) may open any message.
- Anyone else needs the Activities module and must be able to open the linked lead or opportunity (the real `assertRecordVisibleForUser`).
- A message with no linked record is admin-only.
- Everything else answers 404, the same as a missing message, and the snapshot is never opened (so nothing is audited for a refused viewer).

**Content:**
- Read **only** through WP-K `readSentSnapshot`, which is hash-verified, decrypted and audited, never re-rendered.
- Unavailable states are explicit: EXPIRED, PENDING, MISSING (no snapshot row → `SNAPSHOT_NOT_FOUND` mapped to MISSING), INTEGRITY_FAILED, DECRYPT_FAILED.
- BCC goes to admins only (WP-K empties it; kept explicit). Technical details (provider id, entry point, actor kind, template, category, consent purpose/basis, reservation, snapshot id/hash, domain, attempts, error, manual-decision flag) are admin-only.

**Sandbox (E14)**, built by `src/lib/communication-timeline/preview.ts`:
- **Iframe:** `<iframe sandbox="" srcDoc=…>` with an empty sandbox (no scripts, forms, popups or top navigation; opaque origin), plus `referrerPolicy="no-referrer"`.
- **CSP:** the srcdoc document starts with `default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'`. Nothing remote loads: no pixel, font, stylesheet or tracked URL.
- **Inert rewrite (removed):**
  - script, iframe, object, embed, svg/math, form, meta, link and base elements;
  - comments;
  - `on*` handlers;
  - every URL attribute (href, src, srcset, action, background, target, ...), except `data:image` src;
  - CSS `url()` and `@import`.
- **Base:** `<base target="_blank">`, so a surviving link would need a popup, which the sandbox refuses.
- **Unsubscribe links hidden:** WP-K hides only the List-Unsubscribe targets. The visible preference-page link WP-J puts in the body (`/preferences/pt1.…`) carries the same recipient token. It is now removed from the HTML and the text too, as are the one-click and legacy `/unsubscribe/<id>` links. **For WP-K:** consider doing this in `viewerCopy` itself.

**UI:** `src/components/record-feed/message-timeline.tsx`.
- **Modal:** three tabs (Message, History, Technical details for admins). Its title is the snapshot subject.
- **Unavailable content:** shown as a dashed explanatory box.
- **Note:** "Shown exactly as sent. Images from the web and links are turned off…".
- **Nested history** expands inside the card without opening the modal, with an "Open message" button.

### 1.4 Realtime invalidation (existing SSE, no new infrastructure)
- **Writer:** `signalRecordChanged` sends `pg_notify('crm_record_invalidations', {t, e, i})` inside the projecting transaction, so it is delivered at commit (a rollback wakes nobody, as verified natively).
- **Web:** `realtime-notifications.ts` listens on the **same shared LISTEN connection** as `crm_notifications`.
  - It turns each signal into an opaque ref, HMAC(JWT_SECRET-derived key, `tenant|type|id`), 32 hex characters (`realtime-record-refs.ts`).
  - It coalesces refs per workspace for 250 ms and sends `{type: "record_invalidated", refs}` **only to that workspace's streams**.
  - The record id never reaches a browser.
  - A burst of more than 1,000 pending refs becomes one `record_resync` for that workspace.
  - Platform (null-tenant) streams get nothing.
- **Browser:**
  - `notification-provider.tsx` re-dispatches the signals as window events (`src/lib/realtime-events.ts`), and dispatches a resync on every (re)connect snapshot.
  - The Activity tab compares refs with its own `realtime.ref` and refetches the first page (debounced 300 ms; also on tab visibility).
  - `mergeFeedHead` merges that page into what is shown: no duplicates, older loaded items kept below it, and cursor handling for older pages.
- **Trust:** the NOTIFY payload is trusted for nothing but "refetch". A forged one can only make a tab of that workspace re-read data it may already see, through the normal permission checks.

### 1.5 Notification rules (spec §10 defaults)
**Routine events** (send, delivery, open, click) never notify.

**Sender rules** apply to a user's own send (`actorKind = USER`):
- `SENDER_BOUNCE`: permanent bounce;
- `SENDER_COMPLAINT`;
- `SENDER_FAILURE`: lifecycle FAILED, provider REJECT or RENDERING_FAILURE.

**When a sender rule fires:**
- Exactly once per message and rule: the first matching history row, under the outbox row lock.
- At most one per user and rule per 10 minutes (the cooldown aggregates bulk failures).
- Never for simulator traffic, a soft bounce, or a workflow/API/campaign send.
- Never when the workspace rule is off.
- The user can mute it with the new **`COMMUNICATIONS`** notification category (Account › Preferences).
- The data holds `{type, rule, messageRef, activityId, entityType, entityId}` (the bell links to the record) and **no address or content**.

**Low credits** (`processLowCreditAlerts`, unregistered; §4):
- **Scope:** workspaces with a WP-I credit account and ACTIVE status.
- **Balance:** WP-I `availableNow`, via the new read-only `getAvailableCreditsNow` in `comm-credit-admin.ts`.
- **Alert:** at or below the workspace threshold (default 100 credits) → one notification to each Tenant Admin.
- **Episodes:** one alert per low episode (`lowCreditAlertActive`), re-armed above the threshold, with a 6 h guard against flapping.

**Settings:** table `CommunicationNotificationSetting` (missing row = defaults).
- API `GET/PUT /api/communications/notification-settings`: Tenant Admin, strict body, audited `COMMUNICATION_NOTIFICATION_SETTINGS_UPDATED`.
- Page: Settings › Messaging › **Email alerts**, gated by module `COMMUNICATIONS_EMAIL`.

### 1.6 Permissions and tenant isolation
- **Feed:** a message entry is an activity on the record's feed, so it is visible only when the record is (`assertRecordVisibleForUser` plus the activity scope).
- **Modal:** checks again (§1.3).
- **New tables:** FORCE RLS `tenant_scope`. The history FK is tenant-composite to the outbox, so a row can't point at another workspace's message.
- **Every query** carries an explicit tenant predicate.

## 2. Migration 0194 (`migrations/0194_communication_timeline.sql`)
The migration is additive and idempotent, with `lock_timeout` 5 s and `statement_timeout` 120 s.

**Activity:**
- `latestEventAt`, `latestEventType`, `activitySortAt` (nullable).
- Check `Activity_message_timeline_check`, `NOT VALID`, so there is no scan. It enforces:
  - type and time together;
  - the type vocabulary;
  - `activitySortAt >= createdAt`.
- The two feed expression indexes.

**Indexes:**
- `CommunicationOutbox_tenant_activity_idx` on `(tenantId, activityId)`;
- `CommunicationOutbox_comm_updated_idx` on `(updatedAt, id) WHERE dispatcher = 'COMM_SERVICE'`.

**`CommunicationMessageEvent`:**
- Constraints:
  - source/type check;
  - unique LIFECYCLE per `(tenant, message, type)`;
  - unique `inboxId`;
  - composite FK to `CommunicationOutbox(tenantId, id)` ON DELETE CASCADE.
- Rows are immutable (an `ENABLE ALWAYS` trigger refuses UPDATE; the function is invoker with a fixed search_path and no PUBLIC execute).
- DELETE is allowed, for retention and the outbox cascade.
- FORCE RLS; explicit `crm_app` grants; nothing for PUBLIC or `comm_service`.

**`CommunicationNotificationSetting`:** rules and the alert state, with a FK to Tenant, FORCE RLS and explicit grants.

**No append-only table**, so the hardening lists (`db-migrate-local.js`, `harden-db-roles.sql`, `check-db-roles.sql`, `db-restricted-login-smoke.ts`) are **unchanged**. The history must be deletable for the 2-year retention (input I7), and it is a projection of the append-only inbox, not evidence.

**Large production `Activity` table:** create the two indexes beforehand, out of band, so the migration skips them:
```sql
create index concurrently if not exists "Activity_lead_feed_sort_idx" on public."Activity" ("tenantId", "leadId", (coalesce("activitySortAt", "createdAt")) desc, id desc) where "leadId" is not null;
create index concurrently if not exists "Activity_opportunity_feed_sort_idx" on public."Activity" ("tenantId", "opportunityId", (coalesce("activitySortAt", "createdAt")) desc, id desc) where "opportunityId" is not null;
```
This needs the three columns to exist first; otherwise let 0194 build the indexes in a quiet window.

**Deploy order:** 0194 before the new CRM image (the feed reads the new columns).

## 3. Restricted-login release (B2-6)
- **The runtime login** reads `CommunicationMessageEvent` (feed and modal) and reads/writes `CommunicationNotificationSetting`. The blanket grant of `db-setup-tenant-role-local.js` covers both.
- **The app login (`crm_app`)** runs the job and the projection hook, which write both tables, `Activity`, `Notification` and `CommunicationOutbox.activityId`.
- **`comm_admin_grant_crm_reader('crm_app')` must be re-run after hardening.** Hardening recreates `crm_app`, so 0172's grant to the bootstrap login is gone. Without it, the job's provider backfill is refused (42501), logged and skipped in its savepoint; nothing else is affected. The native check applies it the way the release runbook should.

## 4. Jobs to register (coordinator; not registered here)
`src/lib/server/job-registry.ts`:
```ts
  // Communications P2 WP-L: client-domain email timeline (history rows, one activity per message, latest event and sort key,
  // sender notifications, realtime invalidation) for status changes the CRM makes itself; backfills missed provider events.
  "communications.syncMessageTimelines": {
    name: "communications.syncMessageTimelines", queueClass: "realtime", isRecurring: true,
    repeatMs: 5_000, isTenantScoped: false,
    description: "Projects client-domain email status changes onto lead/opportunity timelines and notifies senders (Communications P2 WP-L).",
  },
  // Communications P2 WP-L: low email credit balance notifies the workspace admins (once per low episode).
  "communications.lowCreditAlerts": {
    name: "communications.lowCreditAlerts", queueClass: "operational", isRecurring: true,
    repeatMs: 15 * 60 * 1000, isTenantScoped: false,
    description: "Warns workspace admins when available email credits drop to their alert level (Communications P2 WP-L).",
  },
  // Communications P2 WP-L: deletes client-domain email history older than 2 years (input I7), in batches.
  "communications.messageHistoryRetention": {
    name: "communications.messageHistoryRetention", queueClass: "operational", isRecurring: true,
    repeatMs: 60 * 60 * 1000, isTenantScoped: false,
    description: "Deletes client-domain email history rows older than 2 years (Communications P2 WP-L).",
  },
```
`scripts/worker.ts`:
```ts
import { processLowCreditAlerts, processMessageHistoryRetention, syncMessageTimelines } from "@/lib/server/comm-timeline";
  "communications.syncMessageTimelines": () => syncMessageTimelines({ limit: 200 }),
  "communications.lowCreditAlerts": () => processLowCreditAlerts({}),
  "communications.messageHistoryRetention": () => processMessageHistoryRetention({ batchSize: 1000, maxBatches: 10 }),
```
`tests/job-registry.test.ts`: +1 realtime and +2 operational recurring jobs. The projection hook needs no registration: it runs inside `communications.projectProviderEvents`.

## 5. Files
**New**
- `migrations/0194_communication_timeline.sql`
- `src/lib/communication-timeline/events.ts` (client-safe vocabulary, rules, labels)
- `src/lib/communication-timeline/preview.ts` (inert sandbox document, token-link scrub)
- `src/lib/server/comm-timeline.ts` (projection core, hook, three jobs, feed reads)
- `src/lib/server/comm-message-history.ts`
- `src/lib/server/comm-notification-settings.ts`
- `src/lib/server/realtime-record-refs.ts`
- `src/lib/realtime-events.ts`
- `src/app/api/communications/messages/[messageRef]/history/route.ts`
- `src/app/api/communications/notification-settings/route.ts`
- `src/app/dashboard/settings/messaging/email-alerts/page.tsx`
- `src/components/record-feed/message-timeline.tsx`
- `scripts/comm-wpl-timeline-native-check.ts`
- Tests: `tests/comm-wpl-timeline.test.ts`, `tests/comm-wpl-sync.test.ts`, `tests/comm-wpl-routes.test.ts`, `tests/comm-wpl-realtime.test.ts`

**Changed (minimal)**
- `src/lib/server/comm-projection.ts`: **hook**, one import, two `projectTenantMessageEvent(...)` calls in `decideTenant` (APPLIED and matched STATUS_CONFLICT), a `timelineInput` helper and a header line.
- `comm-outcomes.ts`: **not changed**.
- `src/lib/server/realtime-notifications.ts`: second channel, coalesced workspace fan-out.
- `src/lib/server/record-feed.ts`: sort key, WP-J email card, nested history, realtime ref.
- `src/types/record-feed.ts`: `sortAt`, `message`, `realtime`.
- `src/components/detail-shell/record-activity-feed.tsx`: realtime refetch, head merge, modal, grouping by `sortAt`.
- `src/components/record-feed/feed-row.tsx`: `atFull`, `extra` slot.
- `src/providers/notification-provider.tsx`: window events.
- `src/lib/repositories/activities-postgres.ts`: `getObjectId` exported (one word).
- `src/lib/server/comm-credit-admin.ts`: `getAvailableCreditsNow` (read-only wrapper of WP-I's snapshot).
- `src/lib/server/notifications.ts`: category `COMMUNICATIONS`.
- `src/components/account/personal-preferences.tsx`: its mute option.
- `src/lib/display/status.ts`: delivery label `COMPLAINED` ("Marked as spam").
- `src/lib/settings-pages.ts`: "Email alerts" entry.

## 6. Evidence (Node 24; logs `wpl-*.log` in the session scratchpad)
| Check | Result |
|---|---|
| **Native check** `scripts/comm-wpl-timeline-native-check.ts`, disposable PG16.14 :55700 | **PASS, both `ENFORCE_TENANT_RLS` modes.** Details below. Generated DB/role count after cleanup 0:0; no warning lines; no password in the log. The cluster was removed afterwards |
| `npx tsc --noEmit -p .` | exit 0 |
| eslint on the 29 changed/new TS/TSX files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (no new setting; uses the existing `JWT_SECRET`) |
| WP-L tests: timeline 15, sync 10, routes + realtime 12 | 37/37 |
| WP-L tests + affected suites (record-feed, record-activity-feed, feed-row-markup, realtime-notifications, notification-sse, record-feed-route, comm-projection, notifications, settings-pages-keywords, record-history) + **`tests/log-redaction-guard.test.ts`** | 15 files, **123/123** |
| Broader related run (`comm-*`, `communication*`, `settings*`, `job-registry`, `activit*`, `record-*`, `notification*`, `realtime*`, `legacy-routes`, `status*`) | 109 files passed, 2 skipped; **1392 passed**, 23 skipped, 0 failed |

**What the native check proves:**
- **Migration and hardening:**
  - The full chain below 0194 (including the other agents' 0186–0193; nothing excluded) was bootstrapped by a superuser `crm_app`, then hardened with `harden-db-roles.sql`: **HARDENED**.
  - **0194 was applied by the non-superuser `crm_owner` with `--upgrade`:** still **HARDENED, with check 20 ok**. A rerun skipped it.
  - Every URL was built and asserted (loopback, generated database, expected login).
- **Schema:**
  - owner, forced RLS, policy, PUBLIC none, explicit `crm_app` DML;
  - every constraint;
  - immutable history;
  - the cross-workspace FK refused;
  - the Activity check;
  - indexes;
  - the trigger function hardened;
  - the outbox cascade.
- **Restricted runtime login (NOBYPASSRLS):** two-workspace isolation on both tables, nothing without a workspace, foreign insert refused, foreign update/delete 0 rows. FORCE: the owner sees nothing.
- **Services, per mode (fresh workspaces A and B):**
  - **Jobs and NOTIFY:**
    - a rolled-back sync delivers no NOTIFY;
    - the job creates one activity per message at the original send time;
    - NOTIFY arrives after commit with ids only;
    - a rerun examines nothing.
  - **Events and sort:**
    - accepted → SENT history;
    - the hook records DELIVERY, a replay adds nothing, and an older late event doesn't move the sort key back;
    - a complaint gives COMPLAINED.
  - **Notifications:**
    - **one** sender notification (category COMMUNICATIONS, no address);
    - a second complaint gives no second notification;
    - a muted category gets nothing;
    - FAILED keeps its `CONSENT_REQUIRED` reason.
  - **Backfill:** a missed provider event is backfilled into its own workspace.
  - **Feed (real permission code):**
    - order by latest eligible event;
    - the card keeps its own time;
    - nested history and the realtime ref;
    - keyset pages of 1 equal the full page in order;
    - workspace B and an OWN-scope non-owner get RECORD_NOT_FOUND.
  - **Modal (real WP-K read):**
    - explicit MISSING;
    - technical details for admins only;
    - B and the OWN-scope user get NOT_FOUND.
  - **Mode true only:** a revoke probe proves the feed reads history on the runtime login.
  - **Settings:** round-trip and audit; B keeps its defaults.
  - **Low credits (real WP-I balance, 5 included credits):** one alert to A's admin only, none on the next run, re-armed above the threshold.
  - **Retention:** deletes only the 3-year-old row.

## 7. Not run, not validated, deviations
- **Not validated:**
  - a browser (the UI was type-checked, linted and unit-tested, not clicked through);
  - real SES events;
  - open/click (no tracking in P2);
  - p95 event-to-UI latency against the proposed 10 s (the design is projection 5 s + sync job 5 s + 250 ms coalesce + 300 ms debounce, not measured);
  - Docker/Compose;
  - the full vitest suite;
  - the WP-J e2e and the projection native test with 0194 present (neither was re-run).
- **Deviations:**
  1. **No `activitySortAt` backfill** (an expression index instead; §1.2).
  2. **The card shows no subject.** Spec §10 asks for "original subject" on the summary, but the subject exists only in the encrypted snapshot (owner decision: app-level encryption; WP-J stores no plaintext). The subject is shown in the modal. Showing it on the card would need a plaintext copy (weakening the encryption decision) or a snapshot decrypt per card. **Owner decision needed** if the card must show it.
  3. **Counters** (opens/clicks counts) are not shown: there are no such events in P2.
  4. **"Configurable significant events as separate activities"** (spec §10) is not built. Every event stays nested in the one activity.
  5. **Notifications for domain/tenant pause, campaign completion and `needsManualDecision`** are not built. Domain/tenant pause belongs with WP-M/WP-N or the domain slice; campaigns are P3.
  6. **No tenant console action for `needsManualDecision` rows** (WP-J listed this for WP-L). The modal shows the flag in technical details. A "treat as sent/failed" action needs a tenant-scoped version of P1-4.7 with its audit and credit handling; left for WP-M or a follow-up.
  7. **The settings route uses `requireTenantAdmin` without a WP-A action.** There is no notification-settings action in the registry; it changes no sending.
- **Off-limits:** nothing touched. `comm-projection.ts` got only the minimal hook listed above.

## 8. What WP-M (reports) can reuse
- **`CommunicationMessageEvent`**:
  - tenant-scoped, indexed `(tenantId, outboxId, occurredAt)` and by `recordedAt`;
  - one LIFECYCLE row per reached status, one PROVIDER row per provider event (true repeats kept, replays not);
  - a clean source for accepted / delivered / bounced (permanent vs temporary) / complained / failed / suppressed / cancelled / expired counts and time series by `occurredAt`;
  - `detailCode` gives "blocked by reason";
  - join `CommunicationOutbox` for `entryPoint` / `category` / sender;
  - `isSimulator` lets reports exclude test traffic;
  - freshness = max(`recordedAt`).
- **`src/lib/communication-timeline/events.ts`**: labels (`timelineEventLabel`, `timelineReason`, `entryPointLabel`, `latestActivityWord`), the outcome rule (`messageActivityOutcome`) and the event vocabulary, so reports and the timeline say the same thing.
- **`Activity.latestEventType` / `outcome`** for COMM_SERVICE activities: per-record "last email outcome".
- **`getAvailableCreditsNow(client, tenantId)`** and **`CommunicationNotificationSetting`** (threshold, `lowCreditAlertActive`, `lowCreditAlertedAt`) for a credits-health tile.
- **`recordRealtimeRef` / `signalRecordChanged`** if a report view wants live refresh per record; the record-invalidation channel can carry other record types with a small extension of `RealtimeRecordType`.
- **`listMessageEvents(run, tenantId, outboxIds)`** for drill-down lists; **`getMessageHistoryForUser`** for a report's "open message" drill-down. It applies the same permission and audit rules.
