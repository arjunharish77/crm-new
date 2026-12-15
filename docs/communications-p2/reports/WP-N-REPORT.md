# P2 WP-N: per-tenant move from the legacy B10 email path to SES; legacy email connector retirement (report)

**Date:** 14 December 2026. **Scope:** P2_PLAN §5 WP-N, §7.10, §8 (M2-6 routing part), §9 (flags/canary); owner decision **Q14 = (a)**; the WP-J report's WP-N list (B10 claim-time WP-H check; automation `send_email` → workflow intent; per-tenant route; block after the window; T29 rollback); the P3 LEDGER P3-03 hook (campaign engine per tenant); the coordinator's added item (14 Dec): **the P3 WP-3K enforced reputation state holds the legacy B10 path** (PAUSED everything, RESTRICTED marketing only).

**State:**
- **Implemented locally and tested locally** (unit tests and a native check on a disposable PostgreSQL 16.14 cluster, both `ENFORCE_TENANT_RLS` modes). The cluster was removed afterwards (generated DB/role count 0:0).
- **Not** reviewed, committed, normal-dev-applied, deployed or production-activated.
- No git write, no npm install, no AWS, VPS or Docker. **Nothing was sent**: no legacy provider existed in the check, and the intent path only writes outbox rows and sealed snapshots (no communications service ran). `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, `comm-claims.ts`, `comm-rows.ts`, P3 files, WP-L files, `job-registry.ts`, `scripts/worker.ts`, the LEDGER and HANDOFF were not touched.
- **Dark by default:** a missing route row is LEGACY, so every workspace behaves exactly as before until a Super Admin starts a canary. The job is not registered.

## 1. What was built

### 1.1 The per-workspace route (migration 0195, `TenantEmailRouting`)

| State | New email | Legacy email connector |
|---|---|---|
| `LEGACY` (missing row) | B10 worker (dispatcher `LEGACY`) | in use |
| `SES_CANARY` | canary-selected messages → WP-J intent (`COMM_SERVICE`); the rest → B10 | in use |
| `SES` | every email → WP-J intent | kept as rollback until `legacyRollbackUntil` = `sesSince` + **14 days** |
| `BLOCKED` | every email → WP-J intent | **refused for new email**: `LEGACY_EMAIL_CONNECTOR_BLOCKED` |

WhatsApp and SMS are never routed or blocked (the route is read only for EMAIL).

**Transitions** (pure rules in `src/lib/communication-routing/email-routing.ts`, **also enforced by a database trigger**):
- `LEGACY → SES_CANARY` (START_CANARY): needs **readiness** and a non-empty canary (percent, users or sources).
- `SES_CANARY → SES_CANARY` (UPDATE_CANARY): readiness; keeps the canary start time.
- `SES_CANARY → SES` (MOVE_TO_SES): readiness **and a healthy canary**; sets the 14-day window.
- `SES_CANARY → LEGACY`, `SES → LEGACY` (ROLLBACK, emergency): no readiness needed; from SES **only before** `legacyRollbackUntil`.
- `SES → BLOCKED` (the daily job only): only **at or after** `legacyRollbackUntil`. `BLOCKED` is final (no transition out; its window can't be reopened).
- Every state change bumps `version` by exactly one (trigger); the Super Admin action uses it as an optimistic lock.

**Readiness** (`evaluateReadiness`; facts loaded by `loadEmailRoutingReadinessFacts` on the locked transaction):
- the four brief preconditions: a domain VERIFIED for sending on an ACTIVE/ENABLED SES tenant; both configuration sets (TX and MKT) READY; a sender that resolves (WP-G `resolveSenderForSendNow`) for an **automation (WORKFLOW) actor** for TRANSACTIONAL; a credit account with a **price in force** and credits available (included + prepaid) or postpaid headroom;
- plus the two features every routed message needs: `COMMUNICATIONS_EMAIL` and `COMMUNICATIONS_EMAIL_WORKFLOW` (ON or TRIAL);
- warnings (not blockers): no automation sender for BUSINESS_COMMUNICATION or MARKETING (those routed messages would be refused `SENDER_REQUIRED`).

**Canary health** (`evaluateCanaryHealth`, over COMM_SERVICE rows since `canaryStartedAt`): at least 1 accepted message, no open `needsManualDecision`, failed + bounced + complained ≤ 5 %. **No minimum duration** is enforced: the "agreed window" (P2_PLAN §9 step 6) is the owner's; the console shows the canary start and counts.

**Canary selection** (once per message, at enqueue; `canarySelects`): the acting user is in `canaryUserIds`, or the legacy source is in `canarySources`, or a **stable per-(workspace, recipient) bucket** (SHA-256 → 0..9999) is below `canaryPercent × 100`. Legacy campaigns never take part in the canary (they follow the state only).

### 1.2 Super Admin control (audited)

- `src/lib/server/comm-email-routing.ts` `changeEmailRoutingForPlatform`: `withPlatformAdminTransaction` (saved membership rechecked on the same owner connection, `app.tenant_id` = the workspace), a per-workspace advisory lock and the row locked, typed confirmation (= the action name), reason (5–1000), `expectedVersion`, database clock; canary users must be users of the workspace. One **PlatformAuditLog** row `COMMUNICATION_EMAIL_ROUTING_CHANGED` (before/after: state, canary percent, user **count**, sources, purpose, window, version; metadata: action, readiness warnings, canary health) in the same transaction.
- Refusal codes: `INVALID_INPUT`, `CONFIRMATION_MISMATCH`, `CANARY_EMPTY`, `CANARY_USER_NOT_FOUND`, `FORBIDDEN`, `TENANT_NOT_FOUND`, `ROUTE_CHANGED`, `TRANSITION_NOT_ALLOWED`, `NOT_READY` (+ blockers), `CANARY_UNHEALTHY` (+ health code), `ROLLBACK_WINDOW_CLOSED`.
- API `GET/PUT /api/platform-admin/communications/email-routing` (`requireConsoleAdmin`, write rate limit, codes only in errors; `GET ?tenantId=` returns route + readiness + canary health).
- Page **Platform admin › Communications › Email routing** (`/platform-admin/communications/email-routing`, nav entry with its own icon) with `PlatformEmailRoutingConsole`. Not run in a browser.
- `platform-audit.ts`: actions `COMMUNICATION_EMAIL_ROUTING_CHANGED` (platform admin, reason required) and `COMMUNICATION_EMAIL_ROUTING_BLOCKED` (SYSTEM), system job name `communications-email-routing`.

### 1.3 Routing every legacy entry point (one place: `queueCommunicationOnClient`)

All legacy email producers go through `queueCommunicationForTenant`, so the route is decided **once, centrally** (after normalising the recipient; `communications.ts`). A routed message goes through WP-J's `createSendIntent` (system runs use the `WORKFLOW` entry point that `enqueueWorkflowSendIntent` wraps) via `src/lib/server/comm-email-routing-send.ts`; it **never writes a LEGACY row and never reaches the B10 connector**. The legacy provider/sender ids are ignored (the WP-G default sender for the actor and category is used); the B16 provider/sender checks now run only on the legacy path.

Producers found (`grep queueCommunicationForTenant` + direct LEGACY inserts):

| Producer | Source | Entry point / actor | Category / purpose |
|---|---|---|---|
| Legacy composer "Send message" (`manual-messages.ts`, `/api/communications/outbox`) | `MANUAL` | INDIVIDUAL / the user | BUSINESS_COMMUNICATION / `business_updates` |
| AI draft send, also after approval (`ai-assistant.ts`, `privileged-actions.ts`) | `AI_ASSISTANT` / `MANUAL` | INDIVIDUAL / the user (re-read with `getCurrentUserById` when only an id is passed) | BUSINESS_COMMUNICATION / `business_updates` |
| Case macro reply (`case-macros-postgres.ts`) | `CASE_MACRO` | INDIVIDUAL / the user | TRANSACTIONAL / `transactional` |
| Automation `send_email` node, every Marketing Journey step (`automations-postgres.ts`) | `AUTOMATION` | WORKFLOW / system | MARKETING / workspace `marketingPurposeKey` (default `newsletter`), **or the node's `emailCategory` / `purposeKey`** |
| Case acknowledgement (`case-inbound-postgres.ts`, automation `send_case_acknowledgement`) | `CASE_AUTO_ACK` | WORKFLOW / system | TRANSACTIONAL / `transactional` |
| Case automation response, case survey | `CASE_AUTOMATION_RESPONSE`, `CASE_SURVEY` | WORKFLOW / system | TRANSACTIONAL / `transactional` |
| Report schedules (`report-schedules-postgres.ts`) | `REPORT_SCHEDULE` | WORKFLOW / system | TRANSACTIONAL / `transactional` |
| Report delivery queue (`queuePendingReportEmailDeliveries`, direct insert) | `REPORT_EMAIL_DELIVERY` | WORKFLOW / system, idempotency key `rep.<delivery>.<index>` | TRANSACTIONAL / `transactional` |
| Running legacy campaign launch steps and test sends (`marketing-communications.ts`) | `MARKETING_CAMPAIGN(_TEST)` | CAMPAIGN / system (needs `COMMUNICATIONS_EMAIL_CAMPAIGNS`) | MARKETING / workspace purpose |
| Journey channel fallback (enqueue- and FAILED-triggered) | the original source | same mapping | same |
| Anything else | `OTHER` | WORKFLOW / system | BUSINESS_COMMUNICATION / `business_updates` |

Behaviour on the routed path:
- **Content:** what the producer already rendered (legacy tokens, snippets, template governance) goes in as ad-hoc subject + text; a missing subject becomes `(no subject)`; CR/LF removed; subject cut to 300. A **new-model template** (blocks / rich text / custom HTML / declared variables) is passed **by id** (it is refused on the legacy path with `TEMPLATE_REQUIRES_COMMUNICATIONS_PATH`, as before).
- **Refusals the legacy path recorded as SUPPRESSED** — emergency stop (`COMMUNICATIONS_PAUSED`), reputation hold, marketing exclusion window / fatigue cap (the workspace's own legacy settings are still applied to `AUTOMATION`/`MARKETING_CAMPAIGN`), and recipient-level intent refusals (`SUPPRESSED`, `OPTED_OUT`, `CONSENT_REQUIRED`, `RECIPIENT_INVALID`, `PURPOSE_*`, `NO_ELIGIBLE_RECIPIENTS`) — return a `SUPPRESSED` result (`dispatcher: COMM_SERVICE`, `refusal` code, `id: null`) and **are never thrown**; the immediate fallback fires as on the legacy path (not while paused/held).
- **Every other refusal** (feature off, sender, configuration set, credits/price, invalid content, unresolved `{{token}}`) is **thrown as the WP-J `SendIntentError`** with its stable code; it is never retried through the legacy connector. `http.ts` maps it (by name, without importing the module) to its WP-J status, and maps `LEGACY_EMAIL_CONNECTOR_BLOCKED` to 409.
- The monthly message counter is not used (Q11: the ledger replaces it on the new path).
- The automation node passes `emailIntent: { category, purposeKey }` from `nodeData.emailCategory` / `nodeData.purposeKey` (no builder UI field was added).

### 1.4 After the rollback window (BLOCKED)

- **Connector settings:** creating or switching on an **EMAIL** connector is refused `LEGACY_EMAIL_CONNECTOR_BLOCKED` (saving it inactive is allowed); WhatsApp/SMS connectors are unaffected (`upsertCommunicationProviderForTenant`).
- **B10 claim:** a leftover LEGACY **email** row of a BLOCKED workspace is set FAILED with `LEGACY_EMAIL_CONNECTOR_BLOCKED` (delivery event FAILED) before any claim or provider contact.
- **New email** is always routed (BLOCKED routes like SES), so no new LEGACY email row can be written.

### 1.5 B10 claim-time checks (`legacyClaimRefusal`, in the worker's prepared transaction, after the message lock)

1. EMAIL: BLOCKED connector → FAILED (above).
2. EMAIL: **WP-H `legacyPreferenceBlock`** on the worker transaction (suppression or opt-out recorded since enqueue; never requires consent) → SUPPRESSED with its code, no claim, no provider contact. Runs for every LEGACY row, i.e. tenants on LEGACY and LEGACY rows still draining during a canary/rollback window (audit F05 closed for B10).
3. **P3 WP-3K:** RESTRICTED + marketing source (`AUTOMATION`, `MARKETING_CAMPAIGN`, `MARKETING_CAMPAIGN_TEST`) → back to QUEUED with `nextAttemptAt` + 5 min (status `HELD` in the tick result).

The B10 worker unit tests mock the exact `queryOne` sequence. These checks run on the worker transaction's own `query` (as `legacyPreferenceBlock` already did at enqueue), so **the existing mocked sequences did not shift** and those tests are unchanged and pass; new tests (`tests/comm-wpn-worker-claim.test.ts`) cover each check, its ordering before the claim, and "no provider contact". `tests/helpers/communication-worker-db.ts` needed no change.

### 1.6 P3 WP-3K hold on the legacy path (coordinator item)

Uses WP-3K's exported read `checkSendingAllowance(client, { tenantId, category: "TRANSACTIONAL", count: 1 }).state` — the **enforced** workspace state (observe mode never sets it); imported lazily so legacy unit tests don't load the reputation module.
- **Enqueue** (`queueCommunicationOnClient`, after the emergency stop): `PAUSED` → every legacy message recorded SUPPRESSED with reason `REPUTATION_PAUSED`; `RESTRICTED` → marketing sources SUPPRESSED `REPUTATION_RESTRICTED`; no fallback; never thrown. A routed workspace held by reputation gets a SUPPRESSED result without an intent.
- **Claim:** `PAUSED` is held like the WP-A stop: the B10 discovery query and `activeCommunicationTenant` (claim and pre-dispatch recheck; also the report delivery queue) exclude a workspace whose `CommunicationSendingState` TENANT row is `PAUSED`, so rows stay QUEUED and nothing starves other workspaces; a row claimed just before a pause is released (`PAUSED`). `RESTRICTED` marketing rows are held at claim (§1.5 item 3).
- **Choice for the owner:** PAUSED holds **all legacy channels** (email, WhatsApp, SMS), exactly like the emergency stop and the WP-3K report's suggested hook. The reputation is about the shared SES account; if PAUSED should hold email only, change `legacyReputationHoldFor` and the two SQL fragments (one constant set) — say so and it is a few lines.

### 1.7 P3 hook (P3 LEDGER P3-03)

- `campaignEmailEngineFor(state)` / `campaignEmailEngineForTenant(client, tenantId)`: **`COMM_V1` when the workspace is on SES or BLOCKED**, LEGACY otherwise (canary keeps legacy campaigns).
- `marketing-communications.ts` (routing only): `assertLegacyEmailLaunchAllowed` now also refuses a legacy **EMAIL** campaign create/start/resume with `LEGACY_EMAIL_CAMPAIGNS_MOVED` once the route is SES/BLOCKED, and the legacy **test send** now runs the same check. The approval paths were not touched.
- **For WP-3A/3F (P3 files, not edited):** when a new email campaign is created, default `engine` to `await campaignEmailEngineForTenant(tx, tenantId)` (in the creating transaction).

## 2. Migration 0195 (`migrations/0195_communication_email_routing.sql`)

- One table, one trigger function (`comm_email_routing_transition`, SECURITY INVOKER, fixed `search_path`, EXECUTE revoked from PUBLIC, `ENABLE ALWAYS`), one policy, explicit grants; `lock_timeout` 5 s / `statement_timeout` 60 s; idempotent; applies as the non-superuser owner.
- Checks: state set, canary percent 0–100, ≤ 50 canary users, canary sources from a fixed list, purpose key format, **state shape** (LEGACY has no window; SES_CANARY has a start; SES has `legacyRollbackUntil > sesSince`; BLOCKED has `blockedAt ≥ legacyRollbackUntil`).
- **RLS enabled and forced**, `tenant_select` SELECT-only policy on `app.tenant_id`: the restricted runtime login reads its own route at enqueue and can't write any. Writes only on the owner path (BYPASSRLS app login).
- Grants: PUBLIC none; `crm_app` (if present) SELECT/INSERT/UPDATE; `comm_service` none. **Not append-only** (state moves both ways), so no hardening-list change.
- **Deploy order:** 0195 **before** the new CRM image (the enqueue path reads the table for every email; a missing table fails closed and stops email enqueue). The previous image ignores the table. Rolling the image back after a workspace moved to SES would send its new email through B10 again (the old image has no route), so roll back only workspaces on LEGACY, or roll forward.
- **Restricted-login release (B2-6):** the tenant runtime role needs SELECT on `TenantEmailRouting` and on `CommunicationSendingState` (WP-3K; read at legacy enqueue and in the worker transaction) in addition to WP-J's list.

## 3. The daily job (not registered; coordinator entry)

`processEmailRoutingRollbackExpiry({ limit })`: every SES row whose `legacyRollbackUntil ≤ now()` → one owner transaction each (`app.tenant_id` = workspace, row locked, database clock, `planEmailRoutingTransition("BLOCK")`): BLOCKED (version + 1), PlatformAuditLog `COMMUNICATION_EMAIL_ROUTING_BLOCKED` (SYSTEM job `communications-email-routing`, channel JOB), notifications (category INTEGRATIONS) to the workspace's tenant admins (≤ 50) and active platform admins (≤ 50). Idempotent; a workspace rolled back meanwhile is skipped; failures are logged as `comm_email_routing_block_failed` (tenant id, error class, SQLSTATE only).

**`src/lib/server/job-registry.ts`** (exact entry):
```ts
  // Communications P2 WP-N: daily, moves workspaces whose 14-day legacy email rollback window ended to
  // BLOCKED (audited, admins notified). Idempotent.
  "communications.emailRoutingRollbackExpiry": {
    name: "communications.emailRoutingRollbackExpiry", queueClass: "operational", isRecurring: true,
    repeatMs: 24 * 60 * 60 * 1000, isTenantScoped: false,
    description: "Retires each workspace's legacy email connector when its 14-day rollback window after the move to Unnatify email (SES) ends: route SES -> BLOCKED, platform audit, admin notifications (Communications P2 WP-N).",
  },
```
**`scripts/worker.ts`**: import `processEmailRoutingRollbackExpiry` from `../src/lib/server/comm-email-routing` (match the file's existing import style) and add
```ts
  "communications.emailRoutingRollbackExpiry": () => processEmailRoutingRollbackExpiry({ limit: 100 }),
```
(Hourly instead of daily is also safe — the job is idempotent — and blocks closer to the exact end of the window.)

## 4. Files

**New:**
- `migrations/0195_communication_email_routing.sql`
- `src/lib/communication-routing/email-routing.ts` (pure rules), `src/lib/communication-routing/sources.ts` (client-safe constants)
- `src/lib/server/comm-email-routing-read.ts` (the one route read), `src/lib/server/comm-email-routing-send.ts` (legacy → intent), `src/lib/server/comm-email-routing.ts` (Super Admin, readiness, canary health, job, P3 hook)
- `src/app/api/platform-admin/communications/email-routing/route.ts`
- `src/app/platform-admin/communications/email-routing/page.tsx`, `src/components/communications/routing/platform-email-routing-console.tsx`
- `scripts/comm-wpn-email-routing-native-check.ts`
- `tests/comm-wpn-email-routing.test.ts`, `tests/comm-wpn-legacy-routing.test.ts`, `tests/comm-wpn-worker-claim.test.ts`, `tests/comm-wpn-routing-admin.test.ts`

**Changed:**
- `src/lib/server/communications.ts` (route at enqueue; B16 checks moved to the legacy branch; `legacyMessageContent` extracted; WP-3K hold at enqueue/discovery/claim/recheck; B10 claim-time checks; report delivery routing; connector BLOCKED refusal)
- `src/lib/repositories/automations-postgres.ts` (send_email node passes `emailIntent`)
- `src/lib/server/marketing-communications.ts` (routing only: `assertLegacyEmailLaunchAllowed`, test send)
- `src/lib/server/platform-audit.ts` (two actions, one system job name)
- `src/lib/server/http.ts` (two mappings)
- `src/app/platform-admin/layout.tsx` (nav entry)
- `tests/communications-smtp-guard.test.ts` (EMAIL connector save now reads the route first), `tests/marketing-campaign-transitions.test.ts` (route read in the key-off case; new SES/BLOCKED/canary case)

## 5. Evidence (Node 24.24.0; logs `wpn-*.log` in the session scratchpad)

| Check | Result |
|---|---|
| **Native check** `scripts/comm-wpn-email-routing-native-check.ts` on disposable PG16.14 (127.0.0.1:55711, `unix_socket_directories=''`, data under `…/scratchpad/wpn-pg`) | **PASS, 26 checks, both `ENFORCE_TENANT_RLS` modes** (`wpn-native-2.log`; first run `wpn-native-1.log` failed only on the check's own keyring fixture lacking a legacy v1 key for the WhatsApp connector save, fixed in the script). Generated DB/role count 0:0; cluster stopped and **removed**; no password in the log (grep count 0) |
| `npx tsc --noEmit -p .` | exit 0 |
| eslint on the 22 changed/new TS files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (65 CRM + 30 service settings; WP-N adds no setting) |
| WP-N unit tests (4 files) | 64/64 (25 rules, 24 routing per entry point/state/canary/refusals/WP-3K/BLOCKED connector, 9 worker claim + report queue, 6 admin + job) |
| Related suites: every `comm-wpn-*`, `communication*`, `communications*` (B10 worker, outbox lease, SMTP guard, unsubscribe, webhooks, producers, worker context), `comm-gates*`, `comm-wpj*`, `comm-wph*`, `comm-reputation*`, `marketing-*`, `automation*`, `manual-messages`, `report-schedules`, `ai-assistant`, `cases-extensions`, `tenant-suspension-sweeps`, `platform-audit*`, `legacy-routes`, `job-registry`, **`log-redaction-guard`** | **67 files, 950/950 passed** (`wpn-vitest-final.log`) |

**What the native check proves:**
- **Migration:** chain below 0195 (all current files, incl. 0193 and WP-L's 0194) bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, URLs explicit and asserted (loopback, port, generated DB); hardened with `harden-db-roles.sql` → **HARDENED**; 0195 applied by the **non-superuser owner** (`--upgrade`) → still **HARDENED with check 20 ok**; rerun **Skipped**.
- **Schema:** owner = migration owner; RLS enabled + forced; SELECT-only policy; no PUBLIC / `comm_service` grant; invoker trigger, no PUBLIC EXECUTE, ENABLE ALWAYS; refused in the database: new route at SES, canary without start, unknown source, LEGACY→SES, wrong version bump, BLOCKED before the window, rollback after the window, every exit from BLOCKED, reopening a blocked window.
- **Restricted runtime login:** sees only its own workspace's route, can't update or insert any, sees nothing without a workspace.
- **Per mode** (false: owner pool; true: the restricted runtime pool, asserted with `current_user`):
  - missing row → LEGACY rows;
  - readiness blockers on an unprepared workspace refuse START_CANARY; a forged platform flag is refused by the saved-membership recheck;
  - START_CANARY (canary by source MANUAL): composer → **COMM_SERVICE**, case acknowledgement → LEGACY; MOVE_TO_SES refused `CANARY_UNHEALTHY` until a canary message is accepted, stale version `ROUTE_CHANGED`; then MOVE_TO_SES with window = exactly 14 days;
  - **on SES, outbox rows with `dispatcher='COMM_SERVICE'` from the legacy entry points:** composer (INDIVIDUAL, BUSINESS), automation step with declared category (WORKFLOW), case acknowledgement, report schedule and the **report delivery queue** (2 recipients; a second worker tick queued nothing twice) — all TRANSACTIONAL; a journey marketing step without consent → `CONSENT_REQUIRED` SUPPRESSED result, no row; **no new LEGACY email row; WhatsApp still LEGACY**;
  - **a LEGACY workspace still gets LEGACY rows**; a suppression mirrored after enqueue → the B10 worker sets the row **SUPPRESSED at claim** (no provider contact);
  - **WP-3K:** PAUSED → new email SUPPRESSED with event reason `REPUTATION_PAUSED`, a queued SMS row never claimed (attempts 0); RESTRICTED → AUTOMATION email SUPPRESSED, MANUAL QUEUED, a queued campaign row **HELD** at claim (QUEUED, attempts 0, next attempt > now + 4 min);
  - **daily job:** window moved into the past → BLOCKED (version 3), audit trail CHANGED, CHANGED, BLOCKED (SYSTEM / `communications-email-routing` / JOB), notifications to the tenant admin and the platform admin; rerun blocked 0;
  - **BLOCKED refuses:** EMAIL connector save → `LEGACY_EMAIL_CONNECTOR_BLOCKED`; WhatsApp connector saved; a leftover LEGACY email row → FAILED `LEGACY_EMAIL_CONNECTOR_BLOCKED`, attempts 0; new email still COMM_SERVICE; ROLLBACK → `ROLLBACK_WINDOW_CLOSED`; campaign engine → COMM_V1;
  - **T29 emergency rollback** (fresh workspace, within the window): new email LEGACY again; the earlier routed row stays COMM_SERVICE (never re-sent by B10).

## 6. Not run / not validated / open points

- **Not run:** the full vitest suite (other agents are mid-edit), `npm run test:comm`, the WP-J e2e, the WP-5 operations check and other WPs' native scripts (port guards), `next build`, a browser pass of the new page, the restricted-login release smoke (`db-restricted-login-smoke.ts`).
- **Transaction boundary:** WP-J's intent runs its own transactions (snapshot I/O must be outside one). A routed message from a producer running inside its own transaction (the automation engine, campaign launch, report delivery queue) commits independently: if the producer's transaction later rolls back, the routed message stays queued. The report queue uses per-recipient idempotency keys so a retried tick never duplicates; other producers have no natural key. Documented, not solved here (would need a post-commit hook in the producers).
- **Not carried on the routed path:** the journey node's per-node throttle and quiet hours, and a delayed fallback's `scheduledAt` (the intent has no "not before"; the service's own rate budget applies). Quiet hours for campaigns are P3 WP-3E's.
- **Timeline:** routed messages get no legacy `createMessageActivity` (the outbox row has no content; WP-L builds one activity per message from the snapshot).
- **Unresolved `{{tokens}}`:** legacy text that still contains a placeholder (the automation node keeps unknown tokens literal) is refused on SES (`TEMPLATE_VARIABLE_INVALID`), never sent with a raw placeholder.
- **Canary health has no minimum duration** (owner's "agreed window"); thresholds are constants (`CANARY_MIN_ACCEPTED = 1`, `CANARY_MAX_PROBLEM_RATE = 0.05`).
- **BLOCKED is final** per Q14; there is no break-glass reopening. If SES is unavailable after the window, the workspace's email stops (the WP-A emergency stop / `COMM_TENANT_SEND_ENABLED` are the remaining levers). Owner may want a Super Admin "reopen" later.
- **Owner choice:** WP-3K PAUSED holds WhatsApp/SMS on B10 too (§1.6).
- Not validated: real SES; real provider behaviour after the move; AWS approvals A1–A3.

## 7. D/T mapping (this package only; local scope)

| ID | WP-N part |
|---|---|
| D02 | Final email is SES only: per-tenant move, legacy email connector retired after the 14-day window (Q14) |
| D08 | Every legacy email producer routed through the one intent path once the workspace is on SES |
| D09 | B10 claim-time WP-H recheck; WP-3K reputation hold on the legacy path |
| T29 | Per-tenant rollback within the window; rollback refused after it; routed rows never re-sent by B10; route decided once per message (no dual send) |
