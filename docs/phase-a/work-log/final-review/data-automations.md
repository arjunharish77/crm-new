# Final review: data integrity, transactions, automation engine, migrations

Reviewer area: transaction-safety/bestEffort, automation engine (segments, stale sweep, queue lease, event backlog, step handlers, write allow-list, webhook outbox), distribution unit mode, leads/opportunities partial updates and rule score, forms submit, campaign launch, tenant suspension, migrations 0148-0163 and the runner. Telephony is out of scope.

## What I checked and ran

- `npm run db:check-migrations` on crm_dev: passed (165 files applied, none modified).
- **Fresh-DB migrate**: made a scratch database, ran `scripts/db-migrate-local.js` with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql`, and it exited 0. Every migration 0001-0164 applied, and the phone normaliser ran in single mode and recorded `0149-phone-v2`. The scratch database was dropped afterwards. crm_dev was not touched.
- **Idempotency**: re-ran each of 0148-0163 by hand against the scratch DB. Every file executes without error, but 0160 corrupts the constraints it rewrites (see M1).
- **Lock probe** on the scratch DB: a row held with `SELECT ... FOR UPDATE` blocks another connection's FK insert into a child table until statement_timeout. A plain `UPDATE` on that row does not block it (see I1).
- vitest: 18 files in this area, 257 tests, all pass: automation-*, automations-postgres, distribution-engine-postgres, form-submission-activity, gamification-automation-client, lead-rule-score, leads-postgres, marketing-campaign-launch-transaction, opportunities-postgres, phone-normalization-v2, tenant-suspension(-sweeps), transaction-safety, webhook-outbox.

## Important

### I1. An automation that changes a lead and then adds it to a list (or creates a case for it) hangs for 30 s, and the list add or case is silently lost. Confidence: high.
- `auditedRecordUpdate` (src/lib/repositories/automations-postgres.ts:432-433) now locks the record with `select * ... for update` on the run's transaction. The lock is held until the segment commits. It is new on this branch: HEAD did a plain UPDATE, which takes FOR NO KEY UPDATE.
- These steps use it: update_lead/update_field, clear_field, assign_owner, tag_lead/star_lead/remove_tag, increment_score.
- `add_to_list` / `remove_from_list` (:653-663) and `create_case` (:948-962) do not get the run's client. They write on a separate pooled connection:
  - `LeadListMember` has an FK to Lead, and so does `Case.relatedLeadId`.
  - The FK check takes FOR KEY SHARE on the lead. That conflicts with FOR UPDATE, so the second connection waits on the run's own transaction, which is waiting on it in JS. Postgres cannot detect this deadlock.
  - After statement_timeout (30 s) the insert fails, and `.catch(() => undefined)` swallows the error. The run then completes "successfully" without the list membership or case.
  - I confirmed the lock semantics with a probe on the scratch DB.
- The same applies to the nested `LEAD_ADDED_TO_LIST` automations that add_to_list fires synchronously from inside the parent segment: any of them that writes the lead also waits 30 s and fails.
- "Update status, then add to list" is a very common workflow.
- **Fix:** in auditedRecordUpdate use `for no key update`. That is enough to serialise writers and diff correctly, and it doesn't block FK inserts. Also consider passing the run's client to the lead-list and case calls, so their rows commit or roll back with the run.

### I2. The A3-13 event backlog is not covered by the A4-13 reactivation cut-off. Confidence: high.
- `releaseWorkspaceAfterSuspension` (src/lib/server/tenant-suspension.ts:56-144) cancels old AutomationQueue, WebhookOutbox and outbox rows. It never touches `AutomationEventBacklog` (0156).
- A4-13's own plan requires this (docs/phase-a/a4-messaging.md:3683 and the decision-22b paragraph): "if A3's overflow queue uses a table of its own, the same rule applies to it".
- What happens after a suspension of more than 7 days:
  - Events queued before or during the suspension, for example a 5,000-lead import whose LEAD_CREATED welcome automation overflowed the per-minute limit, all run on reactivation.
  - The messages they queue get a fresh `nextAttemptAt`, so the outbox cut-off doesn't catch them either.
  - Their QUEUED run-history rows sit as "queued" for the whole suspension.
- **Fix:** in the long-suspension branch:
  - Mark PENDING backlog rows with `"createdAt" < cutoff` as DONE with `lastError = HELD_TOO_LONG_REASON`.
  - Close each row's `executions[]` that are still QUEUED as CANCELLED with the same reason, as is already done for AutomationQueue.
  - Expired-lease PROCESSING rows belong in the same set.

### I3. Suspended workspaces still run automations through two worker sweeps that A4-13 didn't gate. Confidence: high.
- **`journeys.processEnrollmentRefresh`** (`processDueJourneyEnrollmentRefresh`, src/lib/server/marketing-journeys.ts:1132-1145) selects every ACTIVE continuous journey without joining Tenant. It calls `enrollAudienceIntoJourney`, then `enrollRecordsInAutomation`, then `runAutomationInSegments`.
- **`tasks.processOverdue`** (`processOverdueTaskAutomations`, src/lib/repositories/tasks-postgres.ts:1020-1040) fires TASK_OVERDUE automations for every tenant. It also stamps `overdueAutomationEmittedAt`, so those events are spent while the workspace is suspended.
- In those runs:
  - Record writes happen.
  - "Wait for the response" webhooks are called live: they are not held, because they are made inline, not through the outbox.
  - Messages are queued and then held.
- `runAutomationsForEvent`, `enrollRecordsInAutomation` and `runAutomationInSegments` don't check `Tenant.status`. The same gap applies to inbound provider and marketplace webhooks that start automations for a suspended tenant.
- This contradicts A4-13's stated goal: "its webhooks and automations keep running … because none of the cross-tenant sweeps look at Tenant.status".
- **Fix:** add `join "Tenant" t on … and t.status = 'ACTIVE'` to both sweeps. Better still, add one guard at the top of `runAutomationInSegments` (and in `executeAutomationWorkflow` for LIVE mode) that refuses non-ACTIVE tenants, so every remaining path is covered.

### I4. A5-12 rule scores conflict with the automation "Change Lead Score" step, and form-created leads still get score 0. Confidence: high.
- **Lost update.**
  - `updateLeadForTenant` (src/lib/repositories/leads-postgres.ts:~727-729) rewrites `score` to the rule score on every save whenever it differs, even a name-only edit.
  - Automations can still set the score: `increment_score` (automations-postgres.ts:747-761), offered in the builder as "Change Lead Score" (builder-shared.tsx:40). `score` is also in `AUTOMATION_STEP_WRITABLE_FIELDS.Lead` (automation-writable-fields.ts:16), so update_lead can set it.
  - So an automation's score change survives only until someone next edits the lead, then silently disappears. "Recompute All" has the same effect.
- **Gap.**
  - `writeFormSubmission` (src/lib/repositories/forms-postgres.ts:819) still inserts form leads with `score: 0`. A5-12's first bullet was exactly "new leads are inserted with score = 0", and forms are the main lead source for education tenants.
  - The form "UPDATE" duplicate path (:840-866) and automation field updates don't rescore either.
- **Fix:**
  - Decide the model. If scores are rules-only, remove `score` from the step allow-list and hide or retire increment_score. If not, keep an automation adjustment column and add it to the rule score.
  - Compute `ruleScoreForLead` on the form insert, like createLeadForTenant does.
  - Rescore in `auditedRecordUpdate` when a Lead column the rules read changes.

## Minor

- **M1. Migration 0160 is not idempotent, and a re-run corrupts the status CHECKs.** After the first run, `pg_get_constraintdef` renders the constraint as `status = ANY ('{QUEUED,…,CANCELLED}'::text[])`. On a re-run, the regex `'([^']+)'` captures the whole array literal as one element, finds no 'CANCELLED', and rewrites the constraint as `'{"{QUEUED,…,CANCELLED}",CANCELLED}'`. After that only the status CANCELLED passes. I reproduced this on the scratch DB for CommunicationOutbox and MarketingCampaignRecipient. The runner never re-runs an applied file, so this is latent. Fix: guard with `continue when c.def like '%CANCELLED%'`, or match on `unnest` of the parsed array (migrations/0160_suspension_cutoffs.sql:22-31).
- **M2. Lock order inversion.**
  - Automation runs lock the lead (I1) and then a distribute step takes `pg_advisory_xact_lock(assignment-rule)` (distribution-engine.ts:432).
  - `distributeRecord` elsewhere takes the rule lock and then the lead row `for update` (distribution-engine.ts:794, new in A7).
  - Two concurrent runs on the same lead, for example two events each with a distribute step, can deadlock. Postgres detects it and aborts one run as FAILED, and live runs are not retried. This is rare.
- **M3. Backlog double execution after a lease expiry.** `runBacklogEvent` (automations-postgres.ts:2330-2392) checks `status = 'QUEUED'` per execution without claiming it atomically, and the 10-minute backlog lease is never renewed. If one event's runs take longer than 10 minutes, for example many sequential 10 s wait-webhooks, a second worker can claim the event and run the same QUEUED execution in parallel. Fix: claim with `update "AutomationExecution" set status='RUNNING' where id=$1 and status='QUEUED' returning id`, or renew the lease per execution.
- **M4. Long-suspension cut-off misses abandoned claims.** It cancels only `PENDING` AutomationQueue and WebhookOutbox rows. Rows left `RUNNING`/`SENDING` with an expired lease from before the suspension are picked up again after reactivation, however old they are (tenant-suspension.ts:111-141).
- **M5. A4-7 `isSystemError` misclassifies recipient data errors.** It treats every 5-character SQLSTATE as a system error, including class 22 (data) and 23 (integrity), which are usually caused by the recipient. Such a recipient is rethrown and retried every lease, which is the poison-recipient pattern A4-7 set out to remove. Example: an FK failure because the lead was deleted mid-launch self-heals, but a 22xxx data error would loop. Consider treating classes 22 and 23 as recipient errors (marketing-communications.ts:425-429).
- **M6. Form fills take a second pooled connection mid-transaction.** `submitContextualForm` calls `canOpenLead` → `filterVisibleLeadIds` on a second pooled connection while the form transaction holds one (forms-postgres.ts:741-745, form-fills.ts:97). This contradicts the file's own "nothing may take a second pooled connection while the transaction holds one" rule and is a pool-exhaustion risk under load. Pass the transaction client.
- **M7. Pre-existing side effects outside the run's transaction.** `add_to_list` (with its nested automations), `create_case`, `assign_case`/`update_case`/`close_case`, `apply_case_macro` and `call_app_action` run on other connections. They commit even when the run's segment later rolls back, and the case steps can block on rows the run holds. Noted for completeness: not introduced here, but I1 makes the blocking case common.

## Verified OK (no finding)

- **bestEffort.** Savepoint, release and rollback-to are correct. 25P01 falls back to a plain call, and an already aborted transaction (25P02) is rethrown. `assertCommitted` is wired into withTransaction and runScoped. Every caller (forms audit, distribution, webhook, duplicate update and timeline; communications fallback; case message; audit anomaly flag) runs on the transaction client.
- **Segments.** Wait-webhooks are called with no transaction open. A failed segment rolls back only itself. afterCommit tasks (distribution automations) are dropped on rollback. A background webhook row is written on the run's transaction, so it is never sent for rolled-back work. The queue checkpoint/afterCall fencing (attempts token) prevents re-running committed steps on retry, and the same x-webhook-id is used on every retry.
- **Stale-RUNNING sweep, queue due-select, backlog tenant pick, webhook outbox, communications outbox and campaign continuation** all skip non-ACTIVE tenants.
- **Form submit** (A2-3): the lead insert, assignment (unit mode on the same client), webhook row and audit row are in one transaction, and automations are deferred to afterCommit. Duplicate handling follows the trigger's rule order. The UPDATE path locks the lead and writes only safe fields.
- **Partial updates (A5-3/A5-4).** Leads and opportunities write only the sent fields after a `for update` read inside the transaction, and the audit diff is taken against the locked row.
- **Campaign launch (A4-7).** One transaction per recipient. The unique (campaign, entity, step) key plus `on conflict do nothing` makes retries no-ops. The streak behaviour matches the ruling.
- **Migrations 0148-0163.** Ordering is fine, all FK/target tables exist earlier, and CHECKs match the statuses the code writes: CANCELLED is in the outbox and recipient CHECKs, AutomationQueue/WebhookOutbox/AutomationExecution have no status CHECK, the backlog statuses match, and the TenantModuleAuditLog action is allowed. Each file applies on a fresh DB and on crm_dev.
- **Normaliser.** It runs once under the advisory lock, and the trigger is disabled only inside its own transaction. The container has tsx and src, because the Dockerfile copies the full node_modules.
