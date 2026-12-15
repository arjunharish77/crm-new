# P3 WP-3N: workflow integration (report)

**Date:** 14 December 2026. **Scope:** P3_PLAN §5 WP-3N and §6.16. Spec §9 (a category comes from the template's purpose) and §14 (fallback only after a confirmed failure).

It also covers:
- the open points from the P2 WP-N report: the journey step's throttle, quiet hours and delayed fallback were not carried on the routed (SES) path;
- the P3 LEDGER notes: the Do not Email flags replace per-purpose consent, and WP-3I made `split_test` deterministic;
- the coordinator's WP-3J follow-up: pass `automationId` on the WORKFLOW actor.

**State**
- **Implemented locally and tested locally.** That covers unit tests and a native end-to-end check. The check ran on a disposable PostgreSQL 16.14 cluster (127.0.0.1:55780, `unix_socket_directories=''`) with a throwaway Redis (127.0.0.1:6401), the real communications service and a loopback SES stand-in. It passed in both `ENFORCE_TENANT_RLS` modes.
- The cluster, Redis, the storage folder and the migration trees were removed afterwards. The generated DB/role count was 0:0.
- **Not** reviewed, committed, normal-dev-applied, deployed or production-activated.
- **Nothing reached SES.** Every SendEmail went to the loopback stand-in.
- No git write, no npm install, no AWS, VPS or Docker work.
- I did not touch:
  - `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`;
  - `src/lib/communication-html/**`, `comm-senders.ts`, `comm-send-intent.ts`;
  - the WP-3M import files, `job-registry.ts`, `scripts/worker.ts`, the LEDGER or the HANDOFF.
- **Dark by default.** No job is registered. A workspace on the LEGACY route behaves as before, except that new template steps are refused there (see 1.1).

## 1. What was built

### 1.1 Journey / automation send step: an approved template version

**Node fields.** The `send_email` node (email channel) gains:
- `contentMode: "TEMPLATE"`;
- `templateId`: a catalogue version id (WP-3B);
- `emailCategory`, which must equal the version's `purpose`.

Plain-text steps (`contentMode` TEXT, or no template) are unchanged.

**Going live** (`assertTemplateStepsValid`). This check runs on live create, on publish, and on an update that changes what runs. Drafts stay unchecked, like the webhook check. The version must be:
- this workspace's;
- `EMAIL`;
- `APPROVED`;
- active;
- with a purpose equal to the step's category.

Otherwise the step is refused with `AUTOMATION_TEMPLATE_STEP_INVALID:<problem>`. The problems are `TEMPLATE_NOT_FOUND`, `TEMPLATE_NOT_EMAIL`, `TEMPLATE_NOT_APPROVED`, `TEMPLATE_ARCHIVED`, `TEMPLATE_PURPOSE_MISSING`, `CATEGORY_INVALID` and `CATEGORY_MISMATCH`.

Going live then **binds** each version with WP-3B's `markTemplateVersionUsed`, in the same transaction. The bound version can't be deleted afterwards, which is how a campaign version treats its template. WP-J also marks it used on every send.

**Run time.** The same check runs again. The step then calls `queueCommunicationForTenant` with:
- `templateId`, `templateStep: true`;
- `emailIntent.category` set to the version's purpose;
- a stable routed `idempotencyKey`;
- `automationId` (see 1.5).

On the routed path (`communications.ts queueRoutedEmail`), the version goes to WP-J's WORKFLOW intent **by id**. WP-J renders it through WP-3C's delivery pipeline (variables, compliance footer, List-Unsubscribe) and seals the snapshot. The legacy renderer is not used.

**Legacy path.** A template step is refused there with `TEMPLATE_STEP_REQUIRES_COMMUNICATIONS`, the step fails visibly, and nothing is written. This applies to:
- a workspace on the LEGACY route;
- a canary that doesn't select the `AUTOMATION` source.

This is how I read "plain legacy text stays supported on the legacy path only": the legacy (B10) path keeps plain text only. Raw-text steps keep working on both paths, as WP-N built and as P3_PLAN §6.16 says.

**Idempotency.** The key is `wf.<sha256(tenant, automation, step, run segment base, record)>`. A retried segment (the same queue row) answers the message it already queued. A new run or enrolment is a new send, as before.

**Builder UI.**
- The "Send Email" step gets a Content choice: plain text, or an approved email template.
- The template picker lists approved versions, with the category taken from the template. It reads the new `GET /api/automations/email-templates` (internal users, Automations on; names, versions, subjects and purposes only).
- Subject and message are hidden in template mode.
- None of this was run in a browser.

### 1.2 Durable engagement triggers

**Source.** Two append-only histories:
- **P2 WP-L `CommunicationMessageEvent`.** Provider DELIVERY, BOUNCE, COMPLAINT, REJECT and RENDERING_FAILURE rows come from the projection. OPEN and CLICK rows come from WP-3L's tracking endpoints, each keyed by its `CommunicationTrackingEvent` id in `inboxId`. LIFECYCLE FAILED and EXPIRED rows come from the timeline sync.
- **`LeadContactFlagChange`** rows with `source = 'UNSUBSCRIBE'`. The one-click and preference-page unsubscribe sets Do not Email on every lead with that address, so each such lead gets an unsubscribe event.

**Triggers.** Automation trigger types:
- `COMMUNICATION_DELIVERED`, `_OPENED`, `_CLICKED`, `_BOUNCED`, `_UNSUBSCRIBED` (all existed in the builder);
- `_COMPLAINED` (new, labelled "Marked as spam").

They fire for the message's lead or opportunity. The run's record is the current lead (or the opportunity and its lead), plus:
- `communication`: message, event, provider event type, time, category, template, campaign / version / run / variant, `linkKey` and `linkLabel` (from WP-3L's link catalogue: campaign variant scope, or the template scope for workflow mail), `suspectedAutomated`, client class, bounce type, `estimate: true` and the caveat on opens, and the sending automation and step;
- `eventType`, `channel`, `entityType` and `entityId`.

Conditions can test any of these, for example `communication.linkLabel`.

**Suspected-automated events.** Open and click triggers ignore events WP-3L flags as suspected automated (scanners, prefetch, link bursts). They include them only when the trigger has `includeSuspectedAutomated: true` (a switch in the builder). Other trigger types are not affected. This default is my choice; see the open points.

**Caveats in the builder.** Engagement triggers show a short note. The open trigger and the open option of the wait step show **"Opens are estimates: …"** (`OPEN_ESTIMATE_CAVEAT`).

**Unsubscribe context.** The preference token names the recipient, not the message, so an unsubscribe has **no campaign or link context**. The builder says so.

**Durable cursor and exactly once.** The processor is `processAutomationEngagement` in `src/lib/server/automation-engagement.ts`.
- **Cursor.** One per workspace and source (`AutomationEngagementCursor`), keyset `(recordedAt / createdAt, id)`. It moves in the same transaction as the work it covers, and only up to `now() − settle` (default 30 s).
  - Every writer of these rows commits in a short transaction, so an uncommitted row can't be skipped.
  - The upper bound travels as a JS Date (millisecond precision). A row written in the same millisecond as a read is picked up by the next read, so it is delayed, never lost.
  - A new cursor starts 5 minutes back. An automation only sees events recorded after it went live (`publishedAt`).
- **Ledger.** `AutomationEngagementDelivery` is unique per (source event, target), where the target is an automation (TRIGGER) or a waiting queue row (WAIT). The ledger row is written in the same transaction as:
  - the backlog row and QUEUED run (`enqueueAutomationEventOnClient`, new; a client-transaction twin of the existing backlog enqueue), or
  - the queue update.

  So a re-read, a replay, an overlapping cursor or two workers never start or wake anything twice.
- **Running.** `processAutomationEventBacklog` claims each QUEUED run once. The processor drains the workspace's backlog straight after its batch.
- **Backlog full.** If the workspace's automation backlog is full, the whole batch rolls back (cursor and ledger unchanged) and is retried on a later tick.
- **Idle workspaces.** A workspace with only a cursor left (no engagement automations, waits or pending fallbacks) is fast-forwarded without reading events.
- **Legacy (B10) messages.** `dispatchDeliveryEventEffects` keeps firing `COMMUNICATION_*` best-effort for them. They never have `CommunicationMessageEvent` rows, so no event fires twice.

### 1.3 "Wait for engagement" step (journeys)

Journeys run on MANUAL automations, so an engagement trigger can't start a branch inside one. The new step `wait_for_engagement` does this inside the existing engine; there is no second journey builder.

**Settings:**
- events: CLICKED (default), OPENED, or both;
- an optional send step to watch (default: any email this automation sent);
- an optional link label;
- whether to include suspected-automated events (default: no);
- a timeout (default 3 days, at most 30).

**Branches** are "Engaged" and "No engagement". The builder adds them automatically; "Yes" and "No" labels also work.

**How it runs:**
- **First arrival:** an `AutomationQueue` resume row at the deadline. `record.__engagementWaits[step]` holds when it started waiting and the deadline.
- **Woken:** the processor matches the event to the waiting rows of the automation and record that sent the message (through `AutomationMessageLink`). It writes `record.__engagement[step]` and `runAt = now()`. The queue job then follows "Engaged".
- **At the deadline:** it follows "No engagement".
- **TEST runs** don't wait; they follow "No engagement".

### 1.4 Throttle, quiet hours and delayed fallback on the routed path

**Throttle and quiet hours.** In `queueRoutedEmail`, the step's `deliveryControls` are checked before the intent with the **same rule** the B10 worker applies at claim (`routedDeliveryDeferral` and the existing `nextQuietHoursExit`, which is now exported):
- **Quiet hours** are in the workspace time zone and end the wait.
- **Throttle:** this step's routed sends in the last minute per throttle key (`AutomationMessageLink.createdAt`) → wait one minute.
- **Result:** the message comes back as `DEFERRED` with `deferUntil` (no intent, no credits, no row). The engine records the step as WAITING and schedules a resume of **the same step** at that time. The branch stops there; other branches carry on.
- **Kept on purpose:** a step that has only a throttle also gets the default 21:00–09:00 quiet hours, exactly as on the legacy path.
- **The legacy path is unchanged.** The controls ride on the B10 row and apply at claim.

**Delayed fallback, confirmed failures only (spec §14).** Each routed message an automation sends is linked to its step: `AutomationMessageLink`, fallback state `PENDING` when the step has a fallback, plus its delay.

Confirmed failures:
- **Provider evidence:** a PERMANENT bounce, REJECT or RENDERING_FAILURE.
- **CRM status FAILED or EXPIRED**, but only if nothing shows a possible acceptance. Any of the following makes it **SKIPPED_UNCERTAIN**, so it never fires:
  - status `UNKNOWN_ACCEPTANCE`;
  - `needsManualDecision`;
  - a LIFECYCLE `UNKNOWN_ACCEPTANCE` row;
  - a credit-ledger `HOLD` entry for the message;
  - error or detail code `MANUAL_TREATED_AS_FAILED` or `UNKNOWN_ACCEPTANCE_OPEN`.

Not failures: soft bounces, delivery, complaints, suppressed and cancelled.

**When a fallback is due** (`fallbackDueAt` = the failure time + the delay), `processDueAutomationFallbacks`:
1. checks uncertainty again for status failures;
2. **rebuilds** the fallback from the automation version that sent the original, using the step's fallback settings and the record's current values. No message text is stored for it.
3. queues it once and sets the link to `FIRED`.

SMS and WhatsApp fallbacks are written in the same transaction. An email fallback on a routed workspace goes through the intent with the fixed key `wffb.<sha256(tenant, message)>`.

The immediate fallback on a blocked message is unchanged (WP-N already fires it on a routed SUPPRESSED result).

### 1.5 WP-3J: `automationId` on the WORKFLOW actor

- `OutboxInput.automationId` is new. `comm-email-routing-send.ts` (WP-N's routed sender, one line) adds `automationId` to the WORKFLOW actor (`{ kind: "WORKFLOW", tenantId, automationId }`) when the id is safe.
- The automation step passes its automation id.
- The fallback passes the id of the automation that sent the original.
- **Journeys** run on their own automation (`MarketingJourney.automationId`), so a journey step carries that automation id. WP-3J's "Workflow" condition (`message.automationId`, options from the workspace's automations) matches it. The actor type has no separate journey id, and I did not add one, because `comm-send-intent.ts` is off-limits.
- **Evidence:** a unit test that the actor carries it (and drops an unsafe id), and the e2e. In the e2e, a real WP-3J rule `message.automationId = <journey>` pointing at a second sender chose that sender for all 20 journey messages (`RULE_MATCHED`, rule id stored). Another automation's MARKETING sends got the default sender (`DEFAULT_NO_MATCH`).

### 1.6 `split_test` determinism on the routed path

WP-3I already made `split_test` deterministic per (automation, record, step). I made no change; this WP verifies it with:
- a unit test: 40 records, two runs, the same template every time, equal to the independent `splitTestIndex` roll, with routed sends linked to the variant's step;
- the e2e: each of 20 routed messages' variant (step and template) equals the independent roll, and 4 more leads enrolled twice took the same template both times.

## 2. Migration 0202 (`migrations/0202_automation_engagement.sql`)

**New tables.** All three are tenant tables with `tenant_scope` RLS, **enabled and forced**. The `crm_app` login gets SELECT, INSERT, UPDATE and DELETE; `comm_service` gets nothing; PUBLIC gets nothing.
- `AutomationMessageLink`. The primary key and the foreign key are `(tenantId, outboxId)`, cascading from the outbox. A check enforces the fallback state shape. Indexes: throttle, record, due, pending and retention.
- `AutomationEngagementCursor`. The primary key is `(tenantId, source)`.
- `AutomationEngagementDelivery`, with a unique once-key.

**Indexes only** on existing tables (their rows, triggers and grants are unchanged):
- `CommunicationMessageEvent (tenantId, recordedAt, id)`;
- a partial index on the unsubscribe rows of `LeadContactFlagChange`;
- a partial index on the waiting rows of `AutomationQueue`.

**Other properties:**
- Idempotent. `lock_timeout` 5 s, `statement_timeout` 120 s.
- Applies as the non-superuser owner.
- **Not append-only** (fallback states move; retention deletes), so the hardening lists are unchanged.
- The previous image ignores the tables.
- **Deploy order:** 0202 before the new image. The routed send path reads `AutomationMessageLink` only for steps with throttle or quiet hours, and writes it for every routed automation email, so a missing table fails that step.
- **Restricted-login release (B2-6):** the tenant runtime role needs SELECT, INSERT and UPDATE on the three tables and DELETE on none. The worker reads `CommunicationCreditEntry` (HOLD check) and `CommunicationTrackingEvent` / `CommunicationLinkCatalogue` (context) on the tenant transaction.

## 3. Jobs (not registered; coordinator entries)

**`src/lib/server/job-registry.ts`:**
```ts
  // Communications P3 WP-3N: durable engagement triggers, wait-for-engagement wake-ups and confirmed-failure
  // fallback marking from CommunicationMessageEvent / unsubscribe history (cursor + exactly-once ledger).
  "automation.processEngagement": {
    name: "automation.processEngagement", queueClass: "operational", isRecurring: true,
    repeatMs: 15_000, isTenantScoped: false,
    description: "Delivers email engagement events (delivered, opened, clicked, bounced, complained, unsubscribed) to automations and waiting journey steps exactly once, and marks routed fallbacks due after a confirmed failure (Communications P3 WP-3N).",
  },
  "automation.processEngagementFallbacks": {
    name: "automation.processEngagementFallbacks", queueClass: "operational", isRecurring: true,
    repeatMs: 60_000, isTenantScoped: false,
    description: "Sends each due automation channel fallback once (confirmed failures only; never after an uncertain acceptance) (Communications P3 WP-3N).",
  },
  "automation.purgeEngagementHistory": {
    name: "automation.purgeEngagementHistory", queueClass: "maintenance", isRecurring: true,
    repeatMs: 24 * 60 * 60 * 1000, isTenantScoped: false,
    description: "Deletes automation message links older than 180 days (not pending/due) and engagement ledger rows older than 90 days (Communications P3 WP-3N).",
  },
```
Use whichever queue class names the registry actually uses for maintenance jobs.

**`scripts/worker.ts`:** import `processAutomationEngagement`, `processDueAutomationFallbacks` and `purgeAutomationEngagementHistory` from `../src/lib/server/automation-engagement` (match the file's import style), then add:
```ts
  "automation.processEngagement": () => processAutomationEngagement({}),
  "automation.processEngagementFallbacks": () => processDueAutomationFallbacks({ limit: 100 }),
  "automation.purgeEngagementHistory": () => purgeAutomationEngagementHistory({}),
```

## 4. Files

**New:**
- `migrations/0202_automation_engagement.sql`
- `src/lib/automation-engagement.ts` (pure rules)
- `src/lib/automation-engagement-copy.ts` (client-safe wording)
- `src/lib/server/automation-engagement.ts` (processor, fallback, retention, routed deferral, template list)
- `src/app/api/automations/email-templates/route.ts`
- `scripts/automation-engagement-e2e.ts`
- `tests/automation-engagement-rules.test.ts`, `-routing.test.ts`, `-steps.test.ts`, `-processor.test.ts`

**Changed, listed as required (keep minimal):**
- `src/lib/repositories/automations-postgres.ts`:
  - the send step is split into `buildSendStepMessage` (behaviour unchanged for text steps) plus template mode, link, deferral and `automationId`;
  - the `wait_for_engagement` step;
  - the step deferral in the workflow loop;
  - `assertTemplateStepsValid` at the three go-live points;
  - `findTriggeredAutomations` and `enqueueAutomationEventOnClient`;
  - the node type sets.
- `src/lib/server/communications.ts` (routing only):
  - `OutboxInput.templateStep` / `automationId`;
  - the legacy refusal of template steps;
  - in `queueRoutedEmail`: deferral, template by id, `automationId`;
  - `nextQuietHoursExit` exported.
- `src/lib/server/comm-email-routing-send.ts`: `automationId` on the WORKFLOW actor.
- The builder:
  - `step-settings-dialog.tsx` (template mode, wait step settings, caveats);
  - `builder-sidebar.tsx` (trigger note, open caveat, include-suspected switch);
  - `builder-shared.tsx` (new step type);
  - `use-automation-builder.tsx` (template list, branch nodes, trigger flag).
- `src/components/automations/trigger-types.ts` (`COMMUNICATION_COMPLAINED`).

## 5. Evidence

Node 24 (`/Users/arjunh/.npm/_npx/17533ff5f2b7389f/node_modules/node/bin`). Logs are under `/private/tmp/claude-502/-Users-arjunh-Documents-crm/6ca1a686-6231-40d6-b1cd-827aaf09fe43/scratchpad/p3n-*.log`.

| Check | Result |
|---|---|
| Native e2e `scripts/automation-engagement-e2e.ts`, `ENFORCE_TENANT_RLS=false` | **PASS, 11 checks** (`p3n-e2e-false-3.log`) |
| Same, `ENFORCE_TENANT_RLS=true` (tenant work on the NOBYPASSRLS runtime login) | **PASS, 11 checks** (`p3n-e2e-true-3.log`). An earlier run (`p3n-e2e-false-1.log`) failed on one timing assertion; see the note below |
| Cleanup | Generated DB/role count 0:0 each run; cluster stopped and its data removed; Redis shut down; no password or key in the logs (grep 0) |
| `npx tsc --noEmit -p .` | exit 0 (`p3n-tsc-3.log`) |
| eslint on the 18 changed or new files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (70 CRM + 30 service settings; WP-3N adds none) |
| WP-3N unit tests (4 files) | 56/56 |
| Automation and journey suites, WP-N, WP-3J routing rules, template catalogue, **`log-redaction-guard`** | 24 files, 346/346 (`p3n-vitest-1.log`) |
| Related communications suites (`communications*`, `communication-*`, `comm-wpj*`, `comm-gates*`, `comm-wph*`, manual messages, report schedules, cases) | 35 files, 546/546 (`p3n-vitest-2.log`) |

**Note on the early e2e failure.** The first run failed one assertion: a click inserted within the same millisecond as the processor's read was picked up on the next read, not that one. That is the millisecond-precision upper bound described in 1.2: a delay, not a loss. The check now waits 5 ms after writing an event. The processor code is unchanged.

**What the e2e proves (each mode):**
- **Migration.**
  - Chain below 0202 (including 0201 routing rules) bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, with URLs explicit and asserted (loopback, port range, generated DB).
  - Hardened → **HARDENED**. 0202 applied by the non-superuser owner (`--upgrade`) → still HARDENED. A rerun is Skipped, and the body re-runs as the owner.
  - The three tables have forced RLS and the `tenant_scope` policy, are owned by the migration owner, and grant nothing to PUBLIC. The indexes exist, and `LeadContactFlagChange` stays append-only.
  - The later 0203 (WP-3M) also applied.
- **Going live:**
  - an unapproved version is refused;
  - the two approved versions are bound (`usedAt` set) and the draft isn't;
  - a WP-3J rule on `message.automationId` is created.
- **Enrolment.** 20 leads are enrolled in a split_test → template step → wait journey on SES routing:
  - 20 WORKFLOW intents (template by id, MARKETING, purpose `newsletter`) and no legacy email;
  - each variant equals the independent roll;
  - each message is linked to its step with the fallback pending;
  - the rule chose the journey's sender (`RULE_MATCHED`);
  - 20 waits are set.
- **Sending.** The real service sent each message exactly once. The sealed snapshots carry each variant's rendered template.
- **Re-run determinism.** A live re-run of 4 leads took the same template on both runs.
- **One CLICK** (tracking event, catalogue label and history row written as WP-3L writes them):
  - the COMMUNICATION_CLICKED automation ran **once**, with message, link key, label, sending automation and the not-suspected flag;
  - the waiting step woke, and its "Engaged" SMS branch ran **once**.
- **Re-reads and other events:**
  - a re-read of the history (cursor moved back an hour) started and woke nothing;
  - a second click ran the trigger once more (one run per event), and the follow-up stayed at one;
  - a scanner click and an open started and woke nothing.
- **Fallback:**
  - a projected hard bounce (through the real projection) made the SMS fallback due; it was queued once, with `fallbackFromOutboxId` and `HARD_BOUNCE`;
  - after UNKNOWN_ACCEPTANCE then FAILED (fixture history rows) the link is `SKIPPED_UNCERTAIN` and nothing is sent.
- **Quiet hours and throttle:**
  - inside quiet hours (workspace zone) the step waits until they end, with no intent;
  - at a throttle of 2 per minute, 2 messages send and the 3rd waits a minute;
  - once the window passed (moved, not waited), it sent once.
- **RLS (restricted login).** Each workspace sees only its own rows; there are none without a workspace; inserting another workspace's row is refused.

**Running woken steps.** In `ENFORCE_TENANT_RLS=true` the e2e runs woken and deferred steps with `processDueAutomationJobsForTenant` inside a tenant context. In `false` mode it uses the worker's `processDueAutomationJobs`. See open point 1.

## 6. Not run / not validated / open points

1. **Worker under RLS (existing behaviour, not tested).** The worker's `processDueAutomationJobs` reads the automation with `getAutomationForTenant`, an ambient query with no tenant context. With `ENFORCE_TENANT_RLS=true`, that read may see nothing and cancel the resume. This affects every existing wait and resume, not only WP-3N; it is a pre-existing pattern. The e2e used the tenant-scoped variant in that mode. Check this before switching on RLS enforcement.
2. **Not run:**
   - the full vitest suite (other agents are mid-edit);
   - `npm run test:comm`;
   - other WPs' native scripts;
   - `next build`;
   - a browser pass of the builder changes (template picker, wait step, trigger caveat).
3. **Unsubscribe context.** Unsubscribes carry no message, campaign or link context, because the preference token has no message ref. If wanted, WP-H (or a follow-up) can add the message ref to the token.
4. **For WP-3L to keep:**
   - OPEN/CLICK history rows keep `inboxId` = the tracking event id;
   - `recordedAt` stays at its default (`now()`), written in short transactions;
   - template-scope link catalogue rows are written for templates sent by workflows, so clicks carry a label (the e2e wrote them).
   - I don't write OPEN/CLICK rows myself.
5. **Default for suspected-automated events (needs owner OK).** Open and click triggers, and the wait step, ignore suspected-automated events by default. The plan says the flag is testable; it still is. Owner may prefer to include them by default.
6. **Soft throttle on the routed path.** It counts committed links, so parallel workers can exceed it slightly; the legacy throttle has the same property. During a canary the legacy and routed budgets are separate.
7. **Template steps.** They need SES or BLOCKED routing, or a canary that selects AUTOMATION. Otherwise the run step fails with `TEMPLATE_STEP_REQUIRES_COMMUNICATIONS`. A rollback to LEGACY makes such steps fail until they are changed back to text.
8. **The WP-N transaction boundary remains.** A routed message commits on its own. The new idempotency key makes a retried segment answer the same message, and the link row is written in the run's transaction, so a rolled-back segment leaves an unlinked message only.
9. **Fallback content.** It is rebuilt at fire time from the automation **version** that sent the original, with current record values. If the step was removed, the link is SKIPPED (`STEP_NOT_FOUND`).
10. **Real conditions not validated:** real SES; real WP-3L tracking traffic; load (many workspaces or high open volumes); retention timing.

## 7. D/T mapping (local scope)

| Item | WP-3N part |
|---|---|
| §6.16 template version + purpose | Template step bound at go-live; category = the template's purpose; WP-3C pipeline via the WORKFLOW intent |
| §6.16 durable engagement triggers | Cursor + exactly-once ledger over `CommunicationMessageEvent` / unsubscribe history; campaign, run, variant and link context; `suspectedAutomated` |
| §6.16 deterministic split_test | Verified on the routed path (unit tests + e2e) |
| WP-N open point | Throttle, quiet hours and delayed fallback carried on the routed path |
| Spec §14 | Fallback only after a confirmed failure; none after UNKNOWN_ACCEPTANCE |
| WP-3J follow-up | `automationId` on the WORKFLOW actor; workflow rule selects the sender (e2e) |
