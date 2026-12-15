# Communications P2 WP-M: basic email reports, Email setup, Email health (report)

**Date:** 14 December 2026. **Scope:** P2_PLAN §5 WP-M and §7.9 (D10 basic, D16 shell, T23 basic, T01 report permissions), as briefed. Read against the P2 plan, the P2 LEDGER (all entries, including the last one: the Do not Email flags replace per-purpose consent for sending), WP-L report §8, the WP-I, WP-N and domain-setup reports, the P1-4.7 platform email console report, the P3 WP-3K reputation report, spec §16/§18, the reporting registry (`inbuilt-reports.ts`, `report-shared.tsx`, `exports.ts`) and the platform-admin pages.

**State:** implemented locally and tested locally. That means unit and route tests, plus a native check on a disposable PostgreSQL 16.14 cluster in both `ENFORCE_TENANT_RLS` modes; the cluster was removed afterwards. It is **not** reviewed, committed, normal-dev-applied, deployed or production-activated.

Nothing sends and nothing calls AWS. There was no git write and no `npm install`. Untouched:
- `apps/unnatividya`, `apps/communications/**` and `packages/communication-contracts/**`;
- the do-not-contact files (`comm-preferences.ts`, `comm-send-intent.ts`, `communications.ts`, lead fields, bulk update);
- the WP-3I and WP-3L files, `job-registry.ts` and `scripts/worker.ts`;
- the LEDGER and HANDOFF.

**No migration:** WP-M adds no migration, so 0200 is not used. Everything it reads already exists, and every read is tenant-scoped or a deliberate Super Admin owner read. The bounded live queries are enough for basic reports; WP-3L's rollups are the scalable answer. A report-only outbox index was considered and left out. A non-concurrent `CREATE INDEX` on `CommunicationOutbox` inside the migration transaction would block writes on a large table.

## 1. What was built

| Area | What it does |
|---|---|
| **Tenant email reports** (4 datasets in the existing inbuilt-report registry) | Workspace-scoped and permission-checked. Every result carries its freshness, metric version, time zone and the window it read. A rate with a zero denominator is `null` ("no data"). An unsupported metric is the string `"N/A"`, never 0 |
| `email_messages` | Emails created in the period. Group by **status, category, sender, domain, day**, route, entry point or reason. A total row comes first. The status buckets (queued, accepted, unknown acceptance, failed, blocked, expired) add up to the total (T23 basic). Reasons are stable codes only: the legacy free-text error becomes `UNCLASSIFIED`, because it can quote an address |
| `email_delivery` | The send cohort is Unnatify email messages created in the period and accepted by SES. For it: delivered, pending, hard and soft bounces, complaints and rejects, with **delivery, bounce and complaint rates** over accepted. Outcomes come from `CommunicationMessageEvent` (WP-L §8), with simulator events excluded and the projected delivery state as the fallback. Legacy (own-connector) sends are counted, but their rates are **N/A** |
| `email_credits` (Tenant Admin) | Per day: credits reserved, **used** (captured), released, granted, expired and adjusted, from the WP-I journal, zero-filled. The summary shows the **balance**: available now (WP-I's own `getAvailableCreditsNow`), the included quota left, prepaid, postpaid, held and whether a price is set. If the workspace has no credit account, it gets no rows and a note |
| `email_suppressions` (Tenant Admin) | Suppression entries by reason (in force, added and revoked in the period), the older legacy list (removals N/A: it keeps no history), and **Do not Email** (owner decision 14 Dec) |
| Do not Email detail | Leads flagged now (the viewer's record scope, merged and deleted leads excluded) and changes in the period from `LeadContactFlagChange`, by source. Shown as N/A if the field doesn't exist yet or the viewer's field permissions hide `doNotEmail` |
| **Email setup** (Settings › Messaging › Email setup, Tenant Admin, read only) | A guided checklist of nine items: features, domain verified, configuration sets READY, sender, Reply-To, postal address, credits and price, reputation, route |
| What each checklist item shows | A status (done, needs action, in progress, info, or pending), what is missing (stable codes) and **who fixes it**: you (workspace admin), Unnatify, or both. Items the workspace admin can fix link to the page where they fix it |
| Checklist readiness | It reuses WP-N's own `loadEmailRoutingReadinessFacts` and `evaluateReadiness`, so it can't disagree with the Super Admin "move to SES" preconditions. It also lists the remaining WP-N blockers |
| Fields that may not exist yet | It reads the postal address (`CommunicationPreferenceSettings.postalAddress`) only when the column exists; otherwise the item shows "Pending" and doesn't block. The reputation tables get the same treatment |
| **Email health** (Platform admin › Email health, Super Admin, read only) | Service heartbeats and readiness by freshness (`comm.service_heartbeat`, including the service's own queue ages). CRM-side queue ages: tenant intents, legacy outbox, platform intents, events waiting for projection, events not picked up, provisioning jobs |
| Email health (continued) | SES quota headroom, from the **WP-3K setting** and the 24-hour accepted count. Quarantined, failed and retrying event projections, and communications dead-letter jobs (24 h). Stuck `UNKNOWN_ACCEPTANCE` (and over an hour) and `needsManualDecision` counts, tenant and platform. The latest credit reconciliation. Each workspace's route, reputation (enforced and observed), domains, sets and queue |
| Email health links | It **links** the existing consoles (controls, domains, routing, credits, reputation, platform email, failed jobs) and duplicates none |
| **Exports** | `GET …/email/{dataset}?format=csv`: every cell goes through `csvQuotedCell` (`csv-safe.ts`). The existing queued export (the Export button in the report viewer: CSV, XLSX or PDF) also renders these keys through `exports.ts`, whose `toCsv` uses `neutralizeSpreadsheetFormula` |

### Rules applied (and engineering choices; object if needed)

- **WP-M-E1, permissions (T01):**
  - The route sits under `/api/reports`, so `requireCurrentUser` already enforces the role's Reports module level.
  - On top of that, the workspace-wide datasets (messages, delivery) need a **Tenant Admin or a role that sees all records**. A role with own-records or team access is refused, because these aggregates span records they can't open.
  - Credits and suppressions need a **Tenant Admin**, the same as the WP-I credit view and the WP-H suppression list. Partners are always refused.
  - The checklist is Tenant Admin only. The health screen requires a Super Admin with a saved membership (`requireConsoleAdmin`).
- **WP-M-E2, live reads, no rollups:** results are read live over the projection, with the window clamped to 366 days and at most 500 groups. WP-3L adds hourly and daily rollups. Freshness is the read time, the latest message change and the latest provider event.
- **WP-M-E3, "accepted" means status SENT:** for Unnatify email, SENT always carries `acceptedAt`. For the legacy route, SENT means handed to the workspace's own connector.
- **WP-M-E4, simulator traffic:** messages to `simulator.amazonses.com` never count, and neither do simulator events (spec §7/§10).
- **WP-M-E5, readiness as the CRM sees it:** the service's `/ready` endpoint can't be reached from the CRM. A worker counts as "Ready" when its heartbeat is at most 60 s old, "Late" up to 5 minutes, and "Not reporting" after that.
- **WP-M-E6, SQS dead-letter depth:** the depth of the AWS SQS dead-letter queues lives in the AWS alarms (P1 WP-11) and is not visible to the CRM. It is reported as not available, never as 0.
- **WP-M-E7, observe mode on the checklist:** in observe mode, the checklist shows only a warning for an observed escalation and never says "paused". This follows the WP-3K rule for tenant admins.

## 2. Files

### New
- `src/lib/communication-reports/datasets.ts`: the dataset registry, metric definitions, window, rates and reconciliation. Pure and browser-safe.
- `src/lib/communication-reports/setup-checklist.ts`: the checklist rules (pure).
- `src/lib/communication-reports/health.ts`: heartbeat, queue, quota and count tones, and the console links (pure).
- `src/lib/server/comm-email-reports.ts`: the dataset SQL, access checks and CSV.
- `src/lib/server/comm-email-setup.ts`: the checklist facts.
- `src/lib/server/comm-platform-health.ts`: the read-only owner transaction for Email health.
- Routes:
  - `src/app/api/reports/inbuilt/email/[dataset]/route.ts`
  - `src/app/api/communications/email-setup/route.ts`
  - `src/app/api/platform-admin/communications/health/route.ts`
- UI:
  - `src/components/communications/reports/email-report-panel.tsx` (group-by select and freshness/notes/summary/definitions)
  - `src/components/communications/setup/email-setup-checklist.tsx`
  - `src/components/communications/health/platform-health-console.tsx`
  - `src/app/dashboard/settings/messaging/email-setup/page.tsx`
  - `src/app/platform-admin/communications/health/page.tsx`
- Tests:
  - `tests/comm-email-reports.test.ts` (19)
  - `tests/comm-email-setup.test.ts` (13)
  - `tests/comm-platform-health.test.ts` (6)
- Native check: `scripts/comm-wpm-reports-native-check.ts`

### Pre-existing files changed (additions only)
| File | Change |
|---|---|
| `src/app/dashboard/reports/_components/report-shared.tsx` | 1 import, plus one spread entry adding the 4 email datasets to `INBUILT_REPORT_OPTIONS` (category "Email") |
| `src/app/dashboard/reports/_components/report-filter-bar.tsx` | 1 import, plus 1 line: the email datasets take the date range |
| `src/app/dashboard/reports/_components/inbuilt-reports-section.tsx` | 1 import, 1 state line, the group-by parameter in the existing ternary, and 2 JSX lines (group-by select, freshness panel) |
| `src/lib/server/exports.ts` | 1 import, plus 1 `else if` so queued exports render `email_*` keys |
| `src/lib/settings-pages.ts` | 1 entry "Email setup", plus 1 separate import line for a new icon (`ListTodo`). `tests/legacy-routes.test.ts` requires each settings page to have its own icon, and every imported icon was already in use |
| `src/app/platform-admin/layout.tsx` | 1 entry "Email health" (the `HeartPulse` icon was already imported) |

**Grants (B2-6):** no new table, so nothing new for the restricted-login release.
- Tenant reports and the checklist read tables that already carry tenant RLS and the runtime login's grants.
- Email health reads `comm.*` only through the comm reader grant (`comm_admin_grant_crm_reader('crm_app')`, as in WP-L).

## 3. Evidence

| Check | Result |
|---|---|
| Native check `scripts/comm-wpm-reports-native-check.ts` on disposable PG16.14 (127.0.0.1:55761, `unix_socket_directories=''`, data under `…/scratchpad/wpm-pg`) | **PASS, 17 checks, both `ENFORCE_TENANT_RLS` modes** (`wpm-native-4.log`). Generated DB/role count 0:0; cluster stopped and **removed**; no password or hex secret in the log (grep 0) |
| `npx tsc --noEmit -p .` | No error in any WP-M file. The only error is in another agent's in-progress `src/lib/automation-split-test.ts` (BigInt literal; WP-3I/3N), outside WP-M (`wpm-tsc-2.log`) |
| eslint on every new and changed file | Clean (`wpm-eslint-1.log`, `wpm-eslint-2.log`) |
| `npm run lint:crm` | Clean (`wpm-lint-crm.log`) |
| `npm run env:check` | OK (70 CRM settings, 30 service settings documented) |
| WP-M tests + `tests/log-redaction-guard.test.ts` | 42/42 (`wpm-vitest-3.log`) |
| Related existing tests: exports (7 files), report schedules, settings registry and keywords, page titles, legacy routes, module access, command permissions, approval inbox, WP-3K routes/UI, P1-4.7 console | 189/189 after the icon fix (`wpm-vitest-related.log` showed the one icon-uniqueness failure, since fixed; `wpm-vitest-4.log`) |

Earlier native runs failed:
- `wpm-native-1.log` and `-2.log` failed on the check's own expected counts. MARKETING is 7 and the day split is 8 / 5; the script's arithmetic was fixed, not the product.
- `wpm-native-3.log` found a **real product bug**: on a login without `USAGE` on schema `comm`, `to_regclass('comm.…')` raises "permission denied for schema" instead of returning null. The health screen now checks schema usage first and looks up `comm` relations only when the schema is usable.

**What the native check proves (logs only in `wpm-*` files in the scratchpad):**

1. The setup:
   - The migration chain through 0198 is bootstrapped by a superuser app login, with explicit and asserted URLs (loopback, the cluster's port, the generated database).
   - It is hardened with `harden-db-roles.sql`: **HARDENED**.
   - `db-migrate-local.js --upgrade` as the non-superuser owner (no SUPERUSER, CREATEROLE or BYPASSRLS) applies nothing, because WP-M has no migration. The database is still **HARDENED**, check 20 ok, and still HARDENED at the end.
2. Synthetic data for two workspaces:
   - A is fully set up, with 13 emails in the window plus simulator, WhatsApp and out-of-window rows that must not count. It also has events, real WP-I ledger reservations (3 reserved, 2 captured, 1 released), suppressions, an older legacy list, 5 leads (2 flagged, 1 flagged but deleted) and Do not Email history.
   - B is bare, with 4 emails, its own suppression and 2 flagged leads.
3. In **both modes** (owner pool, and a generated restricted NOBYPASSRLS runtime login), every aggregate equals the hand-computed value:
   - totals 13 / 1 / 7 / 1 / 2 / 2 / 0 and manual 1;
   - by status, category, route, sender, domain, reason (`UNCLASSIFIED`, with no address leaked) and day (zero-filled);
   - delivery 6 accepted, 3 delivered (the simulator event ignored), 1 hard bounce, 1 soft bounce, 1 complaint, 1 pending: 50 % / 16.67 % / 16.67 %, legacy rate N/A, an empty day null;
   - credits 3 / 2 / 1, with 998 available;
   - suppressions by reason, the older list (removals N/A), Do not Email 2 (the deleted lead excluded), +2/−1.
4. Isolation and access in both modes:
   - B sees only its own data, and a forged tenant parameter is ignored.
   - An all-records member reads messages but not credits; an own-records member is refused.
5. The checklist in both modes:
   - A is all DONE and ready, agreeing with WP-N readiness.
   - B needs features and its domain from Unnatify, and a sender and postal address from its client admin, plus credits.
   - A reputation WARNED and an unconfirmed outside Reply-To turn the reputation, Reply-To and sender items to "needs action", read live.
   - A non-admin is refused.
6. Email health:
   - Before the comm reader grant: `readable=false`, heartbeats null (not an empty list) and event intake not available.
   - After the grant: a FRESH heartbeat with its queue ages, the tenant queue at 1 (age over 23 h), quota headroom 50,000 from the WP-3K setting, stuck 1/1/1, SQS DLQ null, and A's row (LEGACY, 1/1 domain, 2 sets READY).

**Not run:**
- the full vitest suite, because other agents are mid-edit (two `0199` migrations exist: WP-3I's `0199_communication_campaign_ab_resend.sql` and WP-3L's `0199_communication_analytics.sql`);
- a native run including 0199: the chain fails inside WP-3L's in-progress `0199_communication_analytics.sql`, which belongs to WP-3L and was not investigated (`wpm-native-5-with-0199.log`);
- `next build` and a browser pass of the three screens;
- `test:comm`, `db-restricted-login-smoke.ts` and other WPs' native scripts.

## 4. For WP-3L (campaign analytics) and follow-ups

- **Compatible datasets:**
  - The message dimensions are a keyed registry (`DIMENSION_SQL` in `comm-email-reports.ts` and `EMAIL_MESSAGE_DIMENSION_KEYS` in `datasets.ts`).
  - Adding `campaign`, `run` or `variant` dimensions over `o."campaignId"`, `"campaignRunId"` and `"campaignVariantKey"` changes no result shape. Rows are `{ label, …metrics, key }`, the total row has `key = "__TOTAL__"`, and results carry `metricVersion` (`email-basic-v1`).
  - When rollups exist, the datasets can switch their source and keep the contract. WP-3L may also replace `email_delivery` by its rollup metrics with the same keys.
- **Owner or coordinator choices:**
  1. **Scheduled email reports are not wired.** `report-schedules-postgres.ts` has its own renderer list, which WP-M left alone. The on-demand view and the queued export (CSV, XLSX, PDF) work.
  2. **Latent WP-3K bug:** `getAccountSendingStatus` (`comm-reputation.ts`) evaluates `to_regclass('comm.attempt_result')` before `has_schema_privilege`. On a login without the comm reader grant, the **reputation overview throws** instead of showing "not readable". WP-M avoids the call in that case. A one-line reorder in WP-3K's file fixes it.
  3. A report-only outbox index `("tenantId", "createdAt") where channel = 'EMAIL'` can be added out of band (`CREATE INDEX CONCURRENTLY`) if live reads get slow before WP-3L's rollups.
  4. The LEDGER and HANDOFF need the coordinator's entry for WP-M.
