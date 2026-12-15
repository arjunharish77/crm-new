# P3 WP-3K: reputation and sending safety (report)

**Date:** 14 December 2026. **Scope:** P3_PLAN §5 WP-3K, §6.11, §8 M3-6, §9 (`COMM_REPUTATION_ENFORCE`); spec §11 "Reputation defaults", §14, §16; D09, D14, T26; owner decisions **P3-Q12** (spec thresholds; warn → restrict → pause; observe-only first; only a Super Admin restores) and **P3-Q13** (warm-up 500/day, doubling every 2 healthy days, never above 30 % of the account's 24-hour quota). The coordinator's risk note (Q4 no approvals, Q7 tracking on, Q11 unlimited resends, Q14 no frequency cap) is why this is the main guard for the shared SES account.

**State:**
- **Implemented and tested locally:** unit, route and UI render tests, plus a native check on a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes (cluster removed afterwards).
- **Not** normal-dev-applied, deployed or production-activated. **Nothing sends**: no send path was enabled, no job registered.
- No git write, no `npm install`, no AWS/VPS/Docker. `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, the WP-J files, `communication-campaigns.ts`, the WP-3D/3E modules, `job-registry.ts`, `scripts/worker.ts`, the LEDGER and HANDOFF were **not** touched.

**Shared-account warning (stated in the UI and here):** all tenants send from one SES account. Its quota, reputation and enforcement status are shared. WP-3K attributes, contains and pauses one workspace's traffic; it does **not** isolate the account.

## 1. What was built

| Area | What it does |
|---|---|
| Migration **0191** | Settings singleton (thresholds, windows, warm-up, account quota), per-workspace and per-domain sending state, append-only history, the rate cohort, windows, job cursors; RLS forced, explicit grants, three partial indexes on existing tables |
| Pure rules (`src/lib/communication-reputation/rules.ts`) | Rates in exact integer ppm, minimum volume, the state machine (enforce vs observe), Super Admin-only manual transitions, category effect, warm-up doubling and the 30 % cap, `decideSendingAllowance`, notification plan |
| Enforcement in the shared policy path | The WP-A gate (`registry.ts` `decideTenantCommunicationGate`, `comm-gates.ts` snapshot / `checkTenantCommunicationGate` / `evaluateCommunicationAction`) now reads the **enforced** reputation state. Every entry point WP-A knows (INDIVIDUAL, BULK, WORKFLOW, API, CAMPAIGN) is held at intent and at claim **without touching WP-J's files** |
| Job function (`evaluateCommunicationReputation`) | Incremental, idempotent ingest of accepted messages and verified projected events; 7-day / 24-hour rates per workspace, domain and sender; thresholds → transitions; warm-up once per platform day; retention |
| `checkSendingAllowance` | The WP-3F / WP-J call: enforced state + Q13 daily marketing cap, stable refusal codes, never writes |
| Super Admin view and actions | `/platform-admin/communications/reputation`: mode, shared-account status, every workspace's states/rates/warm-up, per-domain and per-sender rates, history; RESTORE / PAUSE / RESTRICT / WARMUP and settings, each with a reason, audited in PlatformAuditLog in the same transaction |
| Notifications | Tenant admins via `createUserNotification`; Super Admins via the platform alert outbox (new kind `COMMUNICATION_REPUTATION`) |

## 2. Decisions applied, and where the brief and the plan differed

- **Thresholds (spec §11 exact values, Q12):** bounce **2 % warn, 3 % restrict, 5 % pause**; complaint **0.03 % warn, 0.05 % restrict, 0.1 % pause**. "At or above" triggers. The brief's example numbers (4 % restrict, 0.08 %) were only examples; the spec values are used. Super Admin can change them (validated: warn ≤ restrict ≤ pause).
- **Windows and minimum volume (P3_PLAN §6.11 / Q12 (a)):** rolling 7 days with ≥ 200 accepted, plus a 24-hour burst check with ≥ 100 accepted. Rate = distinct permanent bounces (or complaints) / accepted messages in the cohort (spec §16). Simulator events, soft bounces and duplicate events never count.
- **State names:** the brief's `NORMAL / WARNED / RESTRICTED / PAUSED` (the plan wrote `WARNING`).
- **Effect when enforced (brief):** RESTRICTED holds **marketing** (transactional and business mail continue); PAUSED holds **every tenant send**. Additionally (plan): an enforced escalation to RESTRICTED/PAUSED **halves the warm-up cap** and restarts the healthy-day streak. The plan's "Super Admin review above a platform threshold while RESTRICTED" is not built: Q4 removed platform review.
- **Observe-only first:** `COMM_REPUTATION_ENFORCE` (CRM env), **default `observe`**; only the exact word `enforce` enforces. Observe mode never changes the enforced state; it records the would-be state in `observedState` and the history (`OBSERVED_WOULD_*`, `enforced=false`) and alerts Super Admins. Tenant admins hear only the warning level in observe mode (never "you were paused").
- **Only a Super Admin restores** — enforced three times: the pure rule (`manualTransition` refuses every non-`PLATFORM_ADMIN` actor), the service (`withPlatformAdminTransaction` rechecks saved membership), and a database CHECK (a `RESTORED`/manual history row needs `PLATFORM_ADMIN`, a user id, a reason and mode `MANUAL`; the job's `SYSTEM` rows can't be a restore). The automatic path can lower only WARNED → NORMAL (engineering choice P3-E-K1 below).
- **Warm-up (Q13):** per workspace and per sending domain, a rolling-24-hour **marketing** cap: 500 × 2^stage, +1 stage after every 2 healthy days, never above 30 % of the account's 24-hour quota (a Super Admin fixed cap can't pass it either). Caps apply in **both** modes (Q13 is not part of Q12's observe-first; engineering choice P3-E-K3).

### Engineering choices (recorded; object if needed)
- **P3-E-K1** WARNED clears automatically when every window is healthy again (it restricts nothing). RESTRICTED and PAUSED never lower automatically.
- **P3-E-K2** A restore restarts the rate cohort from the restore time (`evaluateFrom`), so the same bad cohort can't re-pause a workspace on the next run.
- **P3-E-K3** Warm-up caps are always on (also in observe mode). If the owner wants caps observe-only too, it is a one-line change in `checkSendingAllowance`.
- **P3-E-K4** A healthy day = the scope stayed NORMAL (real and observed, replayed from the history) **and** sent at least `warmupMinAcceptedPerDay` (default 1) marketing emails; a day without sending neither counts nor resets. Days are platform days (Asia/Kolkata), evaluated after they end; at most the last 7 days are considered.
- **P3-E-K5** Fail closed: an unknown category is treated as marketing while RESTRICTED; with no domain named, the strictest domain state of the workspace applies; an unknown stored state reads PAUSED.
- **P3-E-K6** "Daily" = rolling 24 hours (matches the SES 24-hour quota; no time-zone edge).
- **P3-E-K7** The account quota for the 30 % cap is a Super Admin setting (default **50,000**, "today's 50,000" in the plan). The live SES `Max24HourSend` lives in the service's Redis and is not visible to the CRM (see §6).

## 3. Files

### New
- `migrations/0191_communication_reputation.sql`
- `src/lib/communication-reputation/rules.ts` (pure)
- `src/lib/server/comm-reputation.ts` (job, allowance, Super Admin service, notifications)
- `src/lib/server/comm-reputation-http.ts` (error mapping, codes only)
- `src/app/api/platform-admin/communications/reputation/route.ts` (GET overview, PUT settings)
- `src/app/api/platform-admin/communications/reputation/[tenantId]/route.ts` (GET detail, POST action)
- `src/app/platform-admin/communications/reputation/page.tsx`, `src/components/communications/reputation/platform-reputation-console.tsx`
- Tests: `tests/comm-reputation-rules.test.ts` (25), `tests/comm-reputation-routes.test.ts` (9), `tests/comm-reputation-migration.test.ts` (5), `tests/comm-reputation-ui.test.ts` (4)
- Native check: `scripts/comm-reputation-smoke.ts`

### Pre-existing files changed (minimal)
| File | Change |
|---|---|
| `src/lib/communication-gates/registry.ts` | Optional `reputation` on the snapshot; four gate codes (`REPUTATION_PAUSED`, `REPUTATION_RESTRICTED`, `DOMAIN_REPUTATION_PAUSED`, `DOMAIN_REPUTATION_RESTRICTED`); optional `category` / `domainId` on the request; step 4 (after features, so feature-off rows stay CANCELLED) returns **HOLD**; `reputationRefusal` helper |
| `src/lib/server/comm-gates.ts` | Snapshot reads `"CommunicationSendingState"` (once the table exists; before 0191 the plain snapshot is used, since no state can exist — positive result cached); `checkTenantCommunicationGate(..., now, { category, domainId })` optional 5th argument; `evaluateCommunicationAction` / `assertCommunicationAction` accept `category` / `domainId`; reputation refuses **sending** actions only (setup stays possible); 4 status entries (409) |
| `src/lib/server/platform-alert-contract.ts` | New alert kind `COMMUNICATION_REPUTATION` (codes and states only) |
| `src/lib/server/platform-audit.ts` | One-line additions: `COMMUNICATION_REPUTATION_RESTORED`, `_PAUSED`, `_RESTRICTED`, `_WARMUP_CHANGED` (tenant, reason required), `_SETTINGS_CHANGED` (platform, reason required) |
| `src/app/platform-admin/layout.tsx` | Nav item "Email reputation" |
| `deploy/vps/.env.example` | `# COMM_REPUTATION_ENFORCE=observe` with its note |
| Append-only lists | `CommunicationSendingStateEvent` appended (existing lines kept, incl. WP-3D's) to `APPEND_ONLY_TABLES` in `scripts/db-migrate-local.js`, `deploy/vps/sql/harden-db-roles.sql`, `deploy/vps/sql/check-db-roles.sql`, the set in `scripts/db-restricted-login-smoke.ts` |

## 4. The call contract for WP-J and WP-3F (exact)

### 4.1 The gate already holds paused workspaces (no WP-J change needed for PAUSED)
Both WP-J call sites already go through the WP-A snapshot, which now carries the enforced reputation state:
- intent: `comm-send-intent.ts checkGate` → `loadTenantCommunicationGateSnapshot` + `evaluateCommunicationAction` / `decideTenantCommunicationGate`;
- claim and the service's pre-send recheck: `comm-rows.ts tenantEligibility` → `checkTenantCommunicationGate`.

A PAUSED workspace (or, with the domain unknown, any PAUSED domain) is therefore refused at intent and **HELD** at claim for every entry point today. A RESTRICTED workspace is held for **every** category until WP-J passes the category (fail closed).

### 4.2 Three one-argument additions WP-J should make (so RESTRICTED lets transactional mail through and domain states are exact)
```ts
// comm-rows.ts tenantEligibility (claim + pre-send recheck):
const gate = await checkTenantCommunicationGate(tx, row.tenantId, entryPoint, new Date(row.dbNow),
  { category: row.category, domainId: row.sendingDomainId });          // row must select "sendingDomainId"

// comm-send-intent.ts checkGate (intent), both branches:
evaluateCommunicationAction(action, snapshot, communicationActor, { recordModule, category: input.category, domainId });
decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS[entryPoint], category: input.category, domainId });
// (domainId = the resolved sender's domainId; if checkGate runs before resolveSender, pass category only —
//  the strictest-domain rule then applies, and the claim recheck uses the exact domain.)
```
Add to `SEND_INTENT_STATUS`: `REPUTATION_PAUSED`, `REPUTATION_RESTRICTED`, `DOMAIN_REPUTATION_PAUSED`, `DOMAIN_REPUTATION_RESTRICTED`, `DAILY_CAP_EXCEEDED`, `DOMAIN_DAILY_CAP_EXCEEDED` (suggested 409). Until then `gateCode()` maps them to `FORBIDDEN`. Contract code on held rows stays `FEATURE_DISABLED` + `HOLD` (as the emergency stop; `packages/communication-contracts` has no "paused" code — add one there if wanted).

### 4.3 `checkSendingAllowance` — the Q13 daily cap (WP-J intent, WP-3F chunks)
```ts
import { checkSendingAllowance } from "@/lib/server/comm-reputation";

const allowance = await checkSendingAllowance(tx, {
  tenantId,                 // the intent/chunk workspace
  category,                 // "TRANSACTIONAL" | "BUSINESS_COMMUNICATION" | "MARKETING"
  count,                    // recipients about to be written as intents (1 per outbox row)
  domainId,                 // optional: "CommunicationDomain".id of the resolved sender (recommended)
  lock: true,               // take the workspace allowance lock (transaction-scoped) — see rule 2
});
// -> { ok: true,  state, remaining: number | null, dailyCap: number | null }
// |  { ok: false, code, state, remaining: number | null, dailyCap: number | null,
//      until: "RESTORE_BY_SUPER_ADMIN" | "ROLLING_24H" | null }
```
**Stable refusal codes** (`ALLOWANCE_CODES`): `INVALID_REQUEST`, `REPUTATION_PAUSED`, `REPUTATION_RESTRICTED`, `DOMAIN_REPUTATION_PAUSED`, `DOMAIN_REPUTATION_RESTRICTED`, `DAILY_CAP_EXCEEDED`, `DOMAIN_DAILY_CAP_EXCEEDED`.

Rules:
1. **Call it inside the transaction that writes the outbox intents**, after the WP-A gate and sender resolution, **before** `reserveCredits`. Works on the restricted runtime transaction (`app.tenant_id` = the workspace) or the owner pool. It never writes and never throws for a refusal (invalid input returns `INVALID_REQUEST`).
2. `lock: true` takes `pg_advisory_xact_lock(0x52455055, hashtext(tenantId))`, so concurrent chunks of one workspace check-and-write one after another. Only meaningful inside a transaction; take it before other row locks (or keep a consistent order with the credit ledger lock, class 727218200).
3. The cap counts **MARKETING** rows only (`dispatcher = 'COMM_SERVICE'`, created in the last 24 hours, status QUEUED/SENDING/SENT/UNKNOWN_ACCEPTANCE or accepted), on the database clock. Transactional and business mail return `remaining: null` (no cap) but are still refused while PAUSED.
4. **WP-3F on `DAILY_CAP_EXCEEDED` / `DOMAIN_DAILY_CAP_EXCEEDED`:** if `remaining > 0`, shrink the chunk to `remaining` and retry; if 0, defer the run (`until: "ROLLING_24H"`; the window frees continuously). On `REPUTATION_*`: pause the run (held; resume after a Super Admin restore). Never split one recipient's intent.
5. **WP-J on refusal:** answer the code (suggested 409), write nothing, reserve nothing.

### 4.4 Optional (not needed for correctness)
In `comm-claims.ts tenantCandidates`, skip workspaces whose `"CommunicationSendingState"` TENANT row is `PAUSED`, so held rows aren't locked and re-held every tick (HOLD re-queues +60 s until the intent expires).

## 5. Job registration (not done here; exact entries)

`src/lib/server/job-registry.ts`:
```ts
  // Communications P3 WP-3K: reputation rates, thresholds (observe/enforce), warm-up (once per platform day).
  "communications.evaluateReputation": {
    name: "communications.evaluateReputation", queueClass: "operational", isRecurring: true,
    repeatMs: 5 * 60 * 1000, isTenantScoped: false,
    description: "Email reputation: ingests accepted messages and projected bounce/complaint events, computes 7-day and 24-hour rates per workspace, domain and sender, applies the thresholds (observe or enforce) and advances warm-up caps (Communications P3 WP-3K).",
  },
```
`scripts/worker.ts`:
```ts
import { evaluateCommunicationReputation } from "@/lib/server/comm-reputation";
  "communications.evaluateReputation": () => evaluateCommunicationReputation({ batchSize: 500 }),
```
`tests/job-registry.test.ts` counts move by one operational recurring job. The function is safe to run concurrently with itself (idempotent cohort writes; state changes under the row lock). It must run after `communications.projectProviderEvents` has produced tenant projections (it reads them; it never writes the projection).

## 6. SES account enforcement status, and P3-AWS1

- **What the CRM reads (read only, no AWS call):** from what P1 exposes — `comm.attempt_result` (accepted in the last 24 h, split tenant/platform; `SES_ACCOUNT_SUSPENDED` / `SES_SENDING_PAUSED` refusals in the last hour) and `comm.service_heartbeat`. Shown on the Super Admin page against the configured account quota. P1's service already holds all sending on the ACCOUNT_PAUSED class and raises `SES_ACCOUNT_PAUSED`; WP-3K adds no second account-level hold.
- **Not visible to the CRM:** `GetAccount` `Max24HourSend`, `SendingEnabled`, `EnforcementStatus` (in the service's Redis / memory). The 30 % cap uses the Super Admin-maintained `accountDailyQuota` (default 50,000). **Follow-up for the `apps/communications` owner:** publish the last good quota and `EnforcementStatus` in `comm.service_heartbeat` (e.g. a `quota` object) so the CRM can use `min(configured, live)`.
- **P3-AWS1 (optional, not requested, not called):** read-only `GetReputationEntity` / `ListReputationEntities` for the provisioner identity to mirror SES tenant reputation status as an extra signal. The thresholds work without it.
- The account-status query scans the last 24 h of `comm.attempt_result` on demand (no index on `finishedAt`); fine for an admin page, worth an index in a later service migration.

## 7. Test results (Node 24, logs `p3k-*` in the session scratchpad)

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 (an earlier run showed errors only in other agents' in-progress test files; the final run is clean) |
| eslint on every new/changed TS/JS file (source, routes, UI, tests, smoke, runner scripts) | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (65 CRM + 30 service settings documented) |
| WP-3K tests (rules 25, routes 9, migration 5, UI 4) + `tests/log-redaction-guard.test.ts` + gates/platform-audit suites | 9 files, 99 tests passed |
| Affected suites (gates, WP-J, WP-H, campaigns, audiences, senders, platform audit) | 26 files, 334 passed; the one failure at the time was the redaction guard on another agent's `communication-audience-expansion.ts` (since fixed by them; passes in the final run) |
| `npx vitest run` (full) | **507 files passed, 8 skipped; 6,548 tests passed, 0 failed** |
| `scripts/comm-reputation-smoke.ts` on disposable PG 16.14 (`…/scratchpad/p3k-pg`, port 55671, `unix_socket_directories=''`, loopback, SCRAM) | **PASS, twice**; generated DB/role count after cleanup **0:0**; no secret in the logs |
| Same cluster: `scripts/comm-gates-smoke.ts` (tree stops at 0179: proves the pre-0191 snapshot fallback) and `scripts/db-restricted-login-smoke.ts` (append-only list) | both PASS |
| Cluster | stopped and deleted; port free |

**What the native check proves:**
- **Migration:** chain below 0191 bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js` with explicit, **asserted** URLs (loopback, the cluster's port, the generated database); hardened; **0191 applied by the non-superuser, non-BYPASSRLS owner**; **HARDENED** after (checks 14/15 included) and after a rerun (skipped); the body re-runs as the owner without error; the owner owns every new table.
- **Database rules (restricted runtime login):** RLS forced — a workspace sees only its own state/history; the runtime can't create/lift state, write history or the cohort, or change settings; the cursor is invisible; history UPDATE/DELETE refused by trigger; a `SYSTEM` restore row, a restore without a reason, and an "enforced" observe row are refused by CHECK; observed state can't be milder than enforced; app login has SELECT/INSERT only on the history; nothing for PUBLIC; trigger functions SECURITY INVOKER, no PUBLIC EXECUTE.
- **Service, both `ENFORCE_TENANT_RLS` modes** (restricted mode asserts `current_user` is the runtime login):
  - **observe (default):** 300 accepted + 1 complaint → enforced state stays NORMAL, `observedState` PAUSED, two `OBSERVED_WOULD_ESCALATE` rows (workspace + domain), every entry point still sends, allowance unaffected, tenant admins get the warning text (never "paused"), Super Admin alerts queued; simulator and soft bounces excluded from the rates; a replay records nothing and writes the cohort once;
  - **enforce, synthetic projected events:** 1,000 accepted; 2.5 % bounce → **WARNED** (holds nothing); 3.5 % → **RESTRICTED** (marketing and unknown category held at every entry point; transactional sends; allowance `REPUTATION_RESTRICTED`); 5.5 % → **PAUSED** (workspace and domain); the ladder in the history is exactly NORMAL→WARNED→RESTRICTED→PAUSED; duplicate events counted once;
  - **no bypass:** while PAUSED, all 5 entry points × 4 category values are HELD at claim (`REPUTATION_PAUSED` / `HOLD`); `send`, `bulk_send`, `workflow_send` refused at intent; setup (`sender.manage`) still allowed; allowance refuses every category;
  - **isolation:** the other workspace keeps sending; in restricted mode its scoped transaction can't see the paused workspace's rows;
  - **restore:** refused for a tenant admin, for a forged platform flag (saved membership), without a reason and on a stale version; a Super Admin restore writes `COMMUNICATION_REPUTATION_RESTORED` in PlatformAuditLog (actor, tenant, reason, before PAUSED / after NORMAL, request id) and a `RESTORED` history row naming the admin; the still-paused domain keeps holding its own mail (and the strictest-domain rule when the domain is unknown) until restored; the next run does **not** re-pause from the old cohort;
  - **warm-up:** two healthy marketing days → stage 1, cap **1,000** (`DAILY_CAP_EXCEEDED` with `remaining 1000` for 1,001; 1,000 allowed; transactional uncapped); idempotent per day; with the account quota set to 2,000 the cap is **600** (30 %); settings changes audited.

**Unit tests cover:** exact threshold edges (1.99 % / 2 % …; 0.02 % / 0.03 % …), minimum volume on both windows, worst-window selection and reason codes, every enforce/observe transition, "the automatic path can't restore", Super Admin-only manual actions (SYSTEM, tenant user, API key, empty id all FORBIDDEN), category effects, warm-up doubling/reset/neutral days/replay, the 30 % cap (incl. a Super Admin override), escalation halving, per-day health from history, every allowance code, the notification plan and texts, and the gate/no-bypass matrix (all entry points; domain scoping; feature-off rows stay CANCELLED; emergency stop first). Route tests: 401/403/revoked/429, no-store, typed confirmation, strict bodies, stale version, unknown workspace/domain, no-op, invalid transition, audit in the same transaction, notifications, settings validation. UI: shared-account notice, mode, observe badge, actions offered only when they apply.

## 8. Not done / not validated / follow-ups

- **Job not registered** (§5) and **WP-J's three optional arguments not wired** (§4.2): until then RESTRICTED holds transactional mail too (fail closed), and the Q13 cap is enforced only once WP-J / WP-3F call `checkSendingAllowance`.
- **Legacy B10 path** (`communications.ts`, off-limits): the reputation state does not hold legacy tenant sends (they use each tenant's own providers, not the shared SES account, and produce no SES events). If the owner wants PAUSED to stop legacy channels too, the hook is the emergency-stop check in `communications.ts` enqueue and `activeCommunicationTenant` (add a tenant-scoped `"CommunicationSendingState"` PAUSED condition).
- **Live SES quota / enforcement status** not visible to the CRM (§6); P3-AWS1 not requested.
- **UI not run in a browser** (static render tests only; no dev server, keyboard or phone viewport run).
- **Tenant-side view** of the workspace's own reputation state is not built (the entitlements read now reports `REPUTATION_*` codes on sending actions while restricted); WP-3O can add a tenant panel.
- **Rollback:** the previous CRM image ignores 0191 (no enforcement); 0191 is additive, so rolling forward is safe. The gate change is backwards compatible with databases before 0191.
- **Records:** LEDGER/HANDOFF and the phase-0 PROGRESS/TRACEABILITY were not updated (coordinator owns them). Suggested TRACEABILITY: D09 (reputation, warm-up, Super Admin controls), D14 (reputation notifications), T26 (pause with no bypass through every WP-A entry point) — **locally tested**, not deployed; spec §11 thresholds and Q12/Q13 implemented; production activation needs the job registered, WP-J/WP-3F wiring, an agreed observe window, then `COMM_REPUTATION_ENFORCE=enforce` (P3_PLAN §9 step 6).
