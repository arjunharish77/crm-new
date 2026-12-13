# Notification IDs: implementation and two-step rollout

**B08/P0-17, 12 December current audit:** password mutations now pass locally. Expanded activated audit exits **2 for B09 only**; historical producer **B07/B09**. Focused CI-equivalent command still exits 0. [Current B08 evidence/limits](B08_PASSWORD_WRITE_CONTRACT.md); A02 compatible-reader-first separate cutover is unchanged and unperformed outside fixtures.

**P0-16 current audit:** expanded activated audit exits **2 for B08/B09**; historical producer exits **2 for B07/B08/B09**. Focused fixture CI command still exits 0. The new findings concern existing auth/platform writes, not A02 reader compatibility. [Current matrix and next task](SYSTEM_CALLER_PERMISSION_MATRIX.md); compatible-reader-first separate cutover remains unchanged.

**Project continuation:** [current handoff](AGENT_HANDOFF.md) · [progress log](PROGRESS.md). This is the authoritative A02 rollout/rollback procedure, not an instruction to activate production during local P0 work.

**Date:** 11 December 2026. **Decision:** owner approved local implementation after reviewing the design. **Scope:** existing CRM notifications/SSE only; no VPS deployment, global RLS switch, service activation or independent website change is authorized by this document.

## What changed locally

- `notification-reader.ts` performs a bounded CRM-only metadata lookup for IDs, then reads content with explicit authenticated user/tenant predicates. Tenant reads establish their own transaction context. A null-tenant read requires a verified platform subscriber and an active `PlatformAdmin` row. Deleted/inactive users, suspended tenants, read notifications and mismatched recipient/tenant rows are excluded.
- `realtime-notifications.ts` accepts legacy full broadcasts and ID-only signals. Only `id` is used; broadcast recipient/title/body/data fields are ignored. Routing comes from the saved record. Authorized reads are shared across a user's tabs; content is not cached across authorizations.
- Work is coalesced for 20 ms, routed in batches of at most 100 IDs, with at most four concurrent authorized recipient reads and one active batch processor. The pending set and recent-ID dedupe cache are capped at 1,000 entries each; recent IDs expire after 60 seconds. These are internal memory/concurrency bounds, not new commercial usage limits. Unknown IDs are not negatively cached; an early forged signal cannot suppress a later actual insert.
- The existing shared LISTEN connection is retained. Broken connections release their pool slot, signal resynchronization and retry with bounded backoff while subscribers remain. The last unsubscribe destroys the listener and cancels timers. Stale-client errors cannot reset its replacement.
- The SSE route closes on resynchronization; the existing browser EventSource reconnects through authentication and receives its existing unread snapshot. No new browser event type or UI component is needed. Initial subscribe/snapshot failures, early aborts and cancellation clean up timers/subscriptions. Existing session/network/suspension rechecks remain.

Live browser events retain `id`, `type`, `title`, `message`, `data`, `timestamp`. Snapshots retain `type: "snapshot"` and the existing notification fields, with the existing 20-item limit. The browser provider, bell, toasts and independent website are unchanged.

The metadata discovery uses CRM's existing explicit system query path and returns IDs/recipient scope only, never content. It is not a new communications-service permission or permission bypass for content. Existing broader CRM system-role and callable-function findings remain open. Opaque record IDs are still observable on the database channel after cutover; notification contents and recipient details are not published there.

## Why activation is separate

The current deployment script applies migrations **before** replacing the web image. An automatic trigger migration in the reader's first release would therefore send ID-only events to the old reader. The activation file is deliberately **outside `migrations/`**:

[`deploy/vps/sql/notifications-id-payload.sql`](../../deploy/vps/sql/notifications-id-payload.sql)

It replaces only `public.notify_crm_notification_insert`, retaining the existing trigger/channel and saved records. Its payload is exactly `{"id":"<saved notification id>"}`. It runs in a transaction with lock/statement timeouts, uses a fixed search path and introduces no SECURITY DEFINER function. Reapplying the same definition is safe. Historical migrations/bootstrap checksums remain unchanged; fresh bootstrap retains the historical producer until this deliberate second step.

No new environment variables are required. Do not wire this SQL into `deploy.sh` or the default migration runner as part of the first reader release.

## Step 1: compatible reader release

Before any production action, pin the final reviewed commit/image and pass the approved release gates. This repository contains unrelated uncommitted work; the original audit HEAD is not an immutable build of this slice. Obtain a protected baseline backup even though the operator reports demo-only data. Full system-role remediation, new-service permissions and object/key recovery have their own remaining gates.

1. Build/test the reader-compatible image and retain an immutable copy for rollback. Review its actual migration range; deployment approval for this change does not approve every unrelated working-file change.
2. Deploy the compatible reader through the approved CRM-only process, leaving the producer unchanged. Do not restart website/ML/voice services or change shared database credentials.
3. Verify **every** active web instance uses the new reader. A Git checkout hash or mutable `latest` tag is insufficient image provenance.
4. Check saved notifications, bell snapshots, live notifications, tenant/platform filtering, read state, session revocation and browser reconnect with the legacy producer. Record notification ID/trace and reader image; do not log private message contents or credentials.
5. Keep the future restricted communications service disabled while legacy full payloads remain available on the shared database channel.

At this point, rolling back to the original legacy reader is compatible because the producer has not changed. Do not treat this phase as closing the raw-channel exposure.

## Step 2: ID-only producer activation

After step 1 is verified and production activation is separately approved:

1. Confirm the exact CRM database target, compatible reader image on every instance, baseline backup and a reader-compatible rollback image. Review pending SQL locks/load.
2. Run the dedicated SQL file against that target. It is intentionally not part of the first automatic migration/deployment.
3. Check the resulting function definition and a controlled test notification: the raw database event must contain **only** `id`; the recipient must still receive the saved title/message through CRM; other users/tenants must receive no content.
4. Confirm reconnect/snapshot behavior, connection counts, queue bounds, database read/latency impact and error rates under representative activity. Local fixture/unit timing is not a production capacity certificate.
5. Record the applied file SHA-256, database function-definition hash, timestamp, target database and active image IDs in the release evidence. Function activation is tracked separately from `SchemaMigration`; do not fabricate an applied migration ledger row for it.

**Future operator command, not executed by this work:** from `/opt/unnatify-crm`, only after the checks/approval above. This writes the CRM trigger function; it is not a read-only diagnostic.

```bash
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T postgres sh -c 'exec psql -X -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < deploy/vps/sql/notifications-id-payload.sql
```

The SQL file creates no notification fixture and does not change stored content, read flags, tenant data or unrelated functions. No provider requests are made by activation. This does not close the remaining runtime-permission findings or authorize the communications product to go live.

## Rollback and recovery

- Before activation, the reader image can be reverted while the historical producer remains in place.
- After activation, keep the ID-only producer and roll back to a verified **reader-compatible** image. Do not silently restore sensitive shared payloads while a restricted communications role is active. An older reader that only understands full payloads is not a valid rollback image for this stage.
- Database failure or an unreadable/deleted notification never causes a fallback to raw payload content. The stream closes and reconnects through normal auth/snapshot handling. Persistent notifications remain in SQL; PostgreSQL NOTIFY itself is not a durable queue. Snapshot recovery retains the existing 20-unread-item behavior and does not promise an exactly-once toast or replay of all history.
- The activation does not require destructive down-migrations or any rollback of message/financial history. Never use a blanket Compose `down` or restore the live database merely to undo a reader issue.

## Verification and remaining limits

The opt-in temporary-database harness now supports:

```bash
npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids
```

This creates a generated database/roles, verifies the new reader against the historical producer, applies the real phase-two SQL only to that generated database, tests ID-only raw payloads and authorized fan-out, terminates only its own generated-database listener to test recovery, then removes the fixture database/roles. It refuses production mode/non-loopback admin URLs. CI uses this flag with its PostgreSQL 16 service; no production SQL activation is wired into CI.

For the wider audit after fixture activation:

```bash
npx tsx scripts/communications-p0-isolation-check.ts --run --check-notification-ids --audit-boundaries
```

Historical P0-15 result: after B06, the then-tested combined activated audit exits **0** with no findings in tested boundaries; tested B01/B02/B04/B05/B06 and fixture-only B07 pass. Historical-producer mode was rerun and exits **2** for B07 only; raw-channel content remains exposed until the separately approved actual cutover. Every harness run includes B01/B02/B04, A03 producer/bridge B05 headless-trial and B06 function checks. The reader-first activation sequence is unchanged.

Recorded A02 implementation evidence: **331 unit files / 3,969 tests passed**, including 27 focused reader/listener/SSE tests; TypeScript, full CRM lint, lockfile/env checks and the temporary production build passed. The exact CI-equivalent PostgreSQL 16 notification command exited 0 and removed its generated database/roles/cluster. The combined wider audit still returned 2 for the five remaining findings. Details/log references are in [P0 implementation](P0_IMPLEMENTATION.md).

Subsequent B01 verification: **332 files / 3,984 tests**, TypeScript/full CRM lint and focused PG16 checks passed; current audit counts are above. The earlier five-finding A02 result is historical, not the current activated-fixture total. See [progress](PROGRESS.md).

Subsequent B02 verification: **334 files / 4,001 tests**, TypeScript/full CRM lint, temporary source-copy compile and focused PG16 checks passed; current audit counts are above. Temporary dependency symlinks caused outside-root standalone tracing warnings; no deployable Docker/standalone bundle certification. Earlier A02/B01 counts remain historical.

Production cutover, real browser exercise, Docker image release/rollback, representative load and full T01/T29 signoff are not claimed by the local checks. The independent website remains outside this slice.

## B04-A writer continuation — no producer cutover change

The [writer contract](NOTIFICATION_AUDIT_WRITE_CONTRACT.md) adds SQL recipient/preferences/scope checks and caller-client support, without changing SSE payloads or the reader-first producer activation order. The default fixture harness now includes writer checks before B02/A02. Latest Node 24 evidence: **335 files / 4,008 tests**, TypeScript/full CRM lint and PG16.14 checks passed; activated wider audit remains blocked on B04 caller integration/B05/B06. Existing normal-dev/VPS trigger unchanged. No new migration, env flag or automatic producer activation; no B04-A build/Docker/standalone packaging certification.

## Historical B04-B continuation (P0-12)

Headless seat scope and reservation-client timezone/month reads now pass with the new default usage-context fixture. Latest Node 24 evidence: **336 files / 4,015 tests**, TypeScript/full CRM lint and PG16.14 checks passed. The wider audit remains B04/B05/B06, now with a real monthly-alert rollback reproduction. [A03 durable platform-alert bridge](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) is pending approval and unimplemented; it does not alter the A02 ID-only reader/producer rollout. No new database trigger, registry/event consumer, env flag or production activation was performed. Historical-producer audit was not repeated in B04-B; B07 and existing reader-first/recovery requirements remain gates.

## Historical A03 continuation, 11 December 2026 (P0-13)

The [approved internal platform-alert bridge](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) is implemented/tested locally, with 339 unit files / 4,041 tests, type/full lint and focused PG16.14 passing. Usage/scoped-trial alerts now persist a tenant-owned intent and create checked platform notices only after commit, with atomic delivery/ack/retry. The existing authorized reader and browser event remain unchanged. B05/B06 still block wider isolation; historical producer B07 remains a separate cutover gate.

New automatic migration 0166 adds purpose-specific outbox indexes only; it does **not** activate the notification trigger. It was applied only to disposable fixtures. The separate A02 activation SQL and compatible-reader-first rollout remain mandatory. No normal-dev/VPS trigger/env/grant change, provider call or website edit. Build/Docker, Redis cadence/representative load and production recovery remain unverified. Latest logs: `/tmp/comm-p0-a03-*`; see [P0-13](PROGRESS.md#p0-13--11-december-2026-a03-transactional-alerts-and-durable-platform-delivery).

## Historical B05 continuation, 11 December 2026 (P0-14)

Bounded CRM metadata-only trial discovery and exact locked tenant execution now pass with headless two-tenant/race/lifecycle/intent rollback tests in every harness run. **339 unit files / 4,047 tests**, type/full lint and focused PG16.14 pass; activated wider audit exits 2 for **B06 only**. A02 reader/producer/browser contract and the two-step rollout remain unchanged. No new migration or normal-dev/VPS trigger/role/env/provider/website change. B07 activation and broader service/system/release/load/recovery gates remain open. Evidence `/tmp/comm-p0-b05-*`; [P0-14](PROGRESS.md#p0-14--11-december-2026-b05-headless-trial-discovery-and-locked-races).

## Historical B06 continuation, 11 December 2026

Nine-function invoker/EXECUTE hardening and the qualified callable-definer runtime guard pass locally. **339 files / 4,048 tests**, type/full lint and focused PG16.14 pass. Activated audit exits 0 with no tested findings; historical audit exits 2 for B07 only. No normal-dev/VPS producer/schema/role/env change, provider call, deployment or website edit. New automatic migration **0167** changes only the reviewed legacy/report functions, not the notification trigger. It is fixture-applied only; confirm actual external SQL consumers and signatures before release.

A02 compatible-reader-first release and separate producer activation remain mandatory. Zero local findings does not approve service credentials/global RLS or establish whole-system/HTTP/SCIM/build/load/recovery readiness. [Function plan](B06_FUNCTION_PERMISSION_PLAN.md), [P0-15](PROGRESS.md#p0-15--11-december-2026-b06-function-permissions-and-runtime-guard); logs `/tmp/comm-p0-b06-*`.
