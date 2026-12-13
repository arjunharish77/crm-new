# A4-7 report: migration 0159 + one transaction per campaign recipient

Status: DONE_WITH_CONCERNS (one concern: poison recipient, see Findings)

## Files changed
- migrations/0159_campaign_recipient_unique_step.sql (new)
- src/lib/server/marketing-communications.ts (import `withTransaction`; recipient loop in `continueCampaignLaunch`)
- scripts/campaign-launch-atomic-smoke.ts (new, real DB, 9 checks)
- tests/marketing-campaign-launch-transaction.test.ts (new, 2 tests)
- scripts/demo/growth.ts: unchanged. `stepOrder` is NOT NULL with default 1, so its inserts stay valid. demo-seed-smoke passes (55 checks), including the new unique key.

## Migration applied
`npm run db:migrate:local` applied 0159. `MarketingCampaignRecipient."stepOrder"` is integer, not null, default 1. Unique index `MarketingCampaignRecipient_campaign_entity_step_key` exists.

## Backfill / dedupe notes
- SQL is the brief's, with one hardening: the step regex is `'^[0-9]{1,9}$'` (not `'^[0-9]+$'`), so a huge digit string in metadata can't overflow the int cast and abort the migration. A missing, non-numeric or too-long step becomes 1.
- Idempotent: `add column if not exists`, `update ... where "stepOrder" is null`, `create unique index if not exists`. The dedupe is a no-op once the unique index exists.
- Tested on a scratch transaction (rolled back) against the local DB. I reverted the table to its pre-migration shape and seeded 4 rows: one keeper; one duplicate with a QUEUED message; one duplicate with no stepOrder in metadata and a SENT message; one different step. Result: duplicates deleted, the QUEUED duplicate's message became SUPPRESSED with `DUPLICATE_CAMPAIGN_RECIPIENT`, the SENT message was left alone, the other step was kept. Running the migration twice gave the same result.
- Live-data count (brief Step 1, run on the VPS before deploying; I could not run it here): the owner must note the number of duplicate rows. The migration deletes them and stops their unsent messages.

## Tests and smokes
- New and changed tests: 2 pass. `tsc --noEmit -p . --incremental false` is clean. eslint on the changed files is clean. `npm run lint:crm` is clean.
- Full vitest: 286 files / 3,550 tests pass (baseline 285 / 3,548).
- Smokes, run one at a time: campaign-drafts (7), my-call-campaigns (7), unsubscribe (7), system-activity (27), demo-seed (55), audience-batches (10), journey-exit (7), campaign-launch-atomic (9). All pass. No background processes left.

## Findings
1. Failure isolation (proven by unit test and real DB). The smoke installs a temporary trigger (owner connection, dropped afterwards) that rejects the outbox insert for the 15th lead.
   - The launch surfaces the error. The 14 people before it keep their recipient rows and messages (14 rows / 14 messages, 0 unlinked or PENDING). The failed person leaves nothing behind (no row, no message).
   - After removing the trigger, the next run queues the remaining 16: 30 rows, 30 people, 30 messages. Nobody gets a second message.
   - The unit test shows the same with mocked transactions: a@ is committed and sent only once, b@ is rolled back, and the retry sends only b@ and c@.
2. Unique key under concurrency (real DB). Two launches in parallel and two `processDueCampaignLaunches` in parallel on the same campaign gave 30 rows / 30 people / 30 messages. The database also refuses a duplicate row directly (23505). Drip step 2's message is scheduled about 60 minutes out from creation and is never due now. Every recipient row is linked to its message.
3. Concern: a poison recipient. This is behaviour that already existed, and the brief keeps it. If one recipient always throws (for example, a template error that depends on that record), `continueCampaignLaunch` rethrows, `launchState.afterId` is not advanced, and each retry stops at the same person. The people after them in that batch are never reached, and the failure shows only as `lastError` on the campaign. The brief didn't ask for per-recipient skip-and-record, so I did not add it. It is probably worth a follow-up, for example catching per recipient, counting failures in `launchState`, and carrying on.

## Deviations
- Brief code adapted to the current file: the `leadTokens(tenantId, ...)` call is async, `renderTemplate` takes its extra mode arguments, and `tokens` is passed to `queueCommunicationForTenant`. These were already in the file and are kept.
- `withTransaction` context is `{ id, tenantId }` (`TenantUser` has no `roleId`).
- The smoke script has extra phases beyond the brief: failure rollback and concurrent launches. The brief's campaignType `ONE_TIME` doesn't exist (the check allows only BROADCAST or DRIP), so the extra campaigns use BROADCAST.
- Regex hardening in the migration, as above.

Commits created: none (owner commits at the end)

## Fix round 1: poison recipient

Approach chosen: classify the error, no attempt counting.
- A recipient's transaction is rolled back as before. If the error is a system error, it is rethrown and the launch retries, as today. A system error is a database error (it carries a five-character SQLSTATE `code`, covering connection loss, deadlock, serialization and the like), a network errno (`ECONN*` and similar), or a message about a timeout or the connection terminating.
- Any other error (a plain `Error` such as an invalid phone, a template or body problem, `RECIPIENT_REQUIRED`) is about that person. `recordFailedRecipient` then writes, in its own statement, one row per step with status FAILED and `metadata` of `{ stepOrder, error (first 500 chars), failedAt }`. It uses `on conflict (campaignId, entityType, entityId, stepOrder) do nothing`, so a retry doesn't duplicate them. The loop then continues, and `afterId` advances as usual.
- Later runs skip them: the existing "already queued" pre-filter skips any record that has a row for the campaign, FAILED included. They are never retried automatically. They show in the campaign's `failed` stat.
- Why classification and not a 3-attempt count: SQLSTATE and errno separate system faults from recipient faults cleanly, and a count would need a half-written row state that the pre-filter and unique key would have to treat specially.
- Caveat: a campaign-wide cause that throws a plain Error for everyone (for example an unapproved or missing template) marks every recipient FAILED instead of stopping the launch. The campaign then completes with all FAILED, which is visible in its stats. Pre-launch validation (`assertTemplatesSendableForTenant`) already catches the common cases. A stop-after-N-consecutive-failures guard could be added if the owner wants one.

Files: src/lib/server/marketing-communications.ts (`isSystemError`, `recordFailedRecipient`, try/catch around the recipient transaction); tests/marketing-campaign-launch-transaction.test.ts (now 3 tests: the rollback test uses a deadlock-coded error and still retries; the new test checks FAILED rows for both steps, a@ and c@ queued once, and the next run makes no queue calls); scripts/campaign-launch-atomic-smoke.ts (now 11 checks; the new phase has one lead with phone "zzz" in an SMS campaign: it ends FAILED, the other 29 are queued once, the launch completes, and a rerun changes nothing).

Verification: tsc clean; eslint clean on the changed files; marketing tests pass; smokes pass: campaign-launch-atomic (11), campaign-drafts, audience-batches. I did not re-run the full vitest suite or `npm run lint:crm` after this round.
Commits created: none (owner commits at the end)

## Fix round 2: consecutive-failure guard

- `continueCampaignLaunch` keeps a failure streak for the run. When a recipient fails with a recipient-attributed error, it is added to the streak. Any recipient whose transaction commits resets it. System errors still rethrow and are not counted.
- At 5 in a row (`LAUNCH_FAILURE_STREAK`), one `delete` removes the FAILED rows for the streak's recipients (matched on tenant, campaign, status FAILED and entity pairs), and the launch throws `CAMPAIGN_RECIPIENTS_FAILING: <last error message>`. The existing handler stores it as `launchState.lastError`, and the worker lease retries. Because the streak's rows are gone, fixing the cause and relaunching retries those people. `afterId` is not advanced past the batch, so nobody is skipped.
- A success inside the streak keeps earlier isolated failures FAILED, as in round 1.
- Streak scope: per run (it resets when a new run starts). FAILED rows from earlier isolated failures are never deleted.
- Tests: the unit test file now has 5 tests. New: 5 consecutive failures stop the launch with no FAILED rows left and the 6th recipient never tried; a relaunch after the fix reaches all 7; an isolated failure stays FAILED. The smoke now has 14 checks. New: a campaign where every phone is invalid stops with `CAMPAIGN_RECIPIENTS_FAILING` and 0 rows left, the error is on the campaign, and after the phones are fixed the retry queues all 30.
- Verification: tsc clean; eslint clean on the changed files; `npm run lint:crm` clean; full vitest 286 files / 3,553 tests pass; smokes pass: campaign-launch-atomic (14), campaign-drafts (7), audience-batches (10).
Commits created: none (owner commits at the end)
