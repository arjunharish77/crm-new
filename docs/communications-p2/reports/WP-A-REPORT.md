# P2 WP-A (Communications gates), API and registry half: report

**Date:** 13 December 2026. **Scope:** the API/registry half of WP-A (P2_PLAN §5, §7.3, §8 M2-2; spec §4, D09, D23):
- the Communications feature keys and actions in the existing registries, default off, with "missing row = off";
- inline trial expiry;
- the platform emergency stop at the API (enqueue) and at the legacy worker, plus a pure function for the service claim path;
- the Super Admin screen and API; the tenant-side read;
- audit of every change.

**State:**
- **Implemented and tested locally:** unit and route tests, and a disposable PostgreSQL 16.14 cluster run in both `ENFORCE_TENANT_RLS` modes. The cluster was removed afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- No git write, no npm install, no AWS/VPS/Docker. `apps/unnatividya`, `apps/communications/**` and `packages/communication-contracts/**` were not touched.
- The claim half (gate checked when a tenant claim is made) is **not built**. §4 says exactly where it goes.
- None of `comm-claims.ts`, `comm-projection.ts`, `comm-intent-jobs.ts`, `comm-outcomes.ts`, `comm-internal-nonce.ts`, `comm-operation-support.ts`, `comm-intents.ts` (nor `comm-rows.ts`) was edited.

Owner decisions applied: Q11 (no gate around `maxMonthlyMessages`; the stop simply skips the monthly reservation for a blocked message, as every blocked message already does) and Q12 (no BYO SES key).

## 1. Design in one paragraph

The five sending keys are rows of the **existing module catalogue** (`PlatformModule`) and are switched per workspace through the **existing** `TenantModuleEntitlement` path (`setTenantModuleStatus`), so dependency rules, trials, the trial job, the emergency CLI, bundles, TenantModuleAuditLog and the PlatformAuditLog row `TENANT_MODULE_CHANGED` all apply unchanged. Unlike the rest of the catalogue (audit F13: no row = ENABLED), **a Communications key with no row is OFF**, through an explicit per-key default in `src/lib/module-availability.ts` used by every runtime read (`getTenantModuleEntitlements`, `isModuleEnabledForTenant`, `getEffectiveModuleStates`). Their TRIAL ends **inline** at `trialEndsAt`. Other keys keep the original behaviour; their SQL statement is unchanged byte for byte. `COMMUNICATIONS_EMAIL_DOMAINS` stays in `CommunicationDomainSettings` (domain slice, with its limit); the registry reads it from there. The emergency stop is a protected singleton table readable by every login and written only by the owner path.

**The keys gate only the new Communications (SES) path.** Legacy tenant email/SMS/WhatsApp (B10 worker, Settings → Integrations) is not gated by them; gating it would have switched off email for every workspace. The **emergency stop is different: it holds all tenant communications**, legacy included.

## 2. Files

### New
- `migrations/0179_communication_gates.sql` (number assigned by the coordinator; re-checked at the end: 0178, **0179**, 0180, 0182 and 0183 exist and 0179 is this file only).
- `src/lib/communication-gates/registry.ts`: pure and browser-safe. It holds:
  - the features, entry points and actions;
  - `communicationFeatureState`;
  - **`decideTenantCommunicationGate`**;
  - `communicationActionPermitted`.
- `src/lib/server/comm-gates.ts`:
  - snapshot loader;
  - **`checkTenantCommunicationGate`** (claim hook);
  - `assertCommunicationAction` / `evaluateCommunicationAction` (API half);
  - tenant read;
  - Super Admin list, stop and feature change.
- `src/lib/server/comm-emergency-stop.ts`: the stop read and SQL fragment, shared by `communications.ts` without an import cycle.
- `src/lib/server/comm-gates-http.ts`: error mapping (codes only).
- **Routes:**
  - `GET /api/platform-admin/communications/gates`;
  - `PATCH /api/platform-admin/communications/gates/[tenantId]`;
  - `GET|PUT /api/platform-admin/communications/emergency-stop`;
  - `GET /api/communications/entitlements`.
- **UI:** `src/app/platform-admin/communications/controls/page.tsx` and `src/components/communications/gates/platform-gates-console.tsx`.
- **Tests:** `tests/comm-gates.test.ts`, `tests/comm-gates-dispatch.test.ts`, `tests/comm-gates-routes.test.ts`, `tests/comm-gates-ui.test.ts`.
- **PG16 smoke:** `scripts/comm-gates-smoke.ts`.

### Pre-existing files changed (minimal)

| File | Change |
|---|---|
| `src/lib/module-availability.ts` | Imports the registry. Campaigns join `NOT_BUILT_MODULE_KEYS`; the five keys join `OFF_BY_DEFAULT_MODULE_KEYS`. New `moduleStatusWhenNoRow`, `isEntitlementStatusOn` and `hasInlineTrialExpiry` |
| `src/lib/module-dependencies.ts` | Four dependency rows: BULK, WORKFLOW (+AUTOMATIONS), API → EMAIL; CAMPAIGNS → BULK + MARKETING |
| `src/lib/server/module-entitlements.ts` | The three reads use the per-key default; Communications keys select `trialEndsAt` for the inline check |
| `src/lib/server/communications.ts` | The enqueue checks the stop on the caller's transaction (SUPPRESSED with reason `COMMUNICATIONS_PAUSED`; no fallback; suppression/fatigue/monthly reservation skipped). The B10 discovery and `activeCommunicationTenant` (claim and pre-dispatch recheck) include the stop condition |
| `src/lib/server/platform-audit.ts` | `COMMUNICATION_EMERGENCY_STOP_STARTED` / `_LIFTED` (Super Admin, no tenant, reason required, fields `active`, `version`). Another agent added entries in the same block concurrently; both are intact |
| `src/app/platform-admin/layout.tsx` | Nav item "Communications controls" |
| `tests/module-availability.test.ts` | Expected `platformUnavailableModules()` now includes the campaigns hook |

## 3. What exists now

### Feature keys (registry `COMMUNICATION_FEATURES`)

| Key | Storage | Requires | Built |
|---|---|---|---|
| `COMMUNICATIONS_EMAIL` | module | — | yes |
| `COMMUNICATIONS_EMAIL_BULK` | module | EMAIL | yes |
| `COMMUNICATIONS_EMAIL_WORKFLOW` | module | EMAIL, AUTOMATIONS | yes |
| `COMMUNICATIONS_EMAIL_API` | module | EMAIL | yes |
| `COMMUNICATIONS_EMAIL_CAMPAIGNS` | module | BULK, MARKETING | **no** (P3 hook, NOT_BUILT: can't be switched on; a row saying ENABLED still reads UNAVAILABLE) |
| `COMMUNICATIONS_EMAIL_DOMAINS` | `CommunicationDomainSettings.enabled` | — | yes (domain slice) |

The entry points map to the feature sets they need:
- INDIVIDUAL → EMAIL;
- BULK → EMAIL + BULK;
- WORKFLOW → EMAIL + WORKFLOW;
- API → EMAIL + API;
- CAMPAIGN → EMAIL + BULK + CAMPAIGNS.

Every listed feature is checked, so a parent switched off by a direct edit still refuses.

New workspaces get explicit DISABLED rows (provisioning uses `isModuleOnByDefault`). Tenant admins don't see the keys on the Modules page until a key is on (the `OFF_BY_DEFAULT` rule, as for Voice bots). Migration 0179 writes **no** entitlement row: "off" comes from the code rule, so a workspace created by any path is off.

### Actions (registry `COMMUNICATION_ACTIONS`): the spec §4 list plus domain, workflow and API

Each maps onto existing names: the role module levels in `lib/module-access.ts`, the workspace-admin rule, API key plus `apiAccessEnabled`, or platform admin.

| Action | Features | Permission |
|---|---|---|
| `send` | INDIVIDUAL | record module write |
| `bulk_send` | BULK | **workspace admin**: fail closed until Q7/WP-J |
| `workflow_send` | WORKFLOW | automations write (author; the run is a system actor) |
| `api_send` | API | API key + `apiAccessEnabled` |
| `template.publish` | EMAIL | workspace admin |
| `sender.manage` | EMAIL | workspace admin |
| `domain.manage` | DOMAINS | workspace admin |
| `consent.manage` | — (always, legally necessary data) | workspace admin |
| `report.export` | EMAIL | reports read |
| `billing.adjust` | — | Super Admin |
| `platform.communication.pause` | — | Super Admin |

`campaign.manage`, `campaign.approve` (P3), `connector.manage` (P4) and `inbox.reply` (P5) are listed with `built: false` and refused with `ACTION_UNAVAILABLE`.

Other rules:
- Partners never pass.
- A platform admin is not a workspace sender.
- The stop refuses only the four sending actions; setup stays possible during a stop.

All action names except `platform.communication.pause` carry the `communication.` prefix.

### Emergency stop (`CommunicationEmergencyStop`, migration 0179)

The table is a singleton with these columns: `active`, `reason`, `startedBy/At`, `liftedBy/At`, `liftReason`, `version`, `updatedAt`.

Constraints:
- An active stop needs who, when and why.
- DELETE and TRUNCATE are refused by `ENABLE ALWAYS` triggers. The trigger function is `SECURITY INVOKER`, has a fixed `search_path`, and EXECUTE is revoked from PUBLIC.
- Row security is on, with a single **SELECT-only** policy (`using (true)`). The restricted runtime and worker transactions read it on their own connection; only the owner path can change it.

**Super Admin `PUT`:**
- It takes a typed confirmation (`STOP` / `RESUME`), a reason of 5–1000 characters and `expectedVersion`, all validated by a strict zod schema.
- It runs in `withPlatformAdminTransaction`, which rechecks saved membership on the same owner connection.
- It locks the row, compares versions, and refuses a no-op.
- The PlatformAuditLog row is written in the same transaction.
- It is behind the console write rate limit.

**Effect while active:**
- **API (enqueue):** every tenant caller goes through `queueCommunicationForTenant`: manual send, AI assistant, campaigns, journeys and automations, case macros, surveys and auto-acks, report schedules. Each message is recorded as **SUPPRESSED** with delivery event reason `COMMUNICATIONS_PAUSED` and is never sent later. No caller sees a new exception, so no record creation (for example an inbound case) fails because of the stop.
- **Legacy B10 worker:** discovery returns nothing and rows stay QUEUED (held). A row claimed just before the stop is released back to QUEUED at the pre-dispatch recheck (status `PAUSED`), with no provider contact. After the lift the held rows go out.
- **Service claim path:** `checkTenantCommunicationGate` returns HOLD. It is not wired yet; see §4.
- **Never affected:** platform sign-in/security mail (`PlatformMessageIntent`, `system-email.ts`).

### Super Admin UI: Platform admin › Communications controls (`/platform-admin/communications/controls`)

- **Emergency stop section:** state, who, when, reason, and a Stop or Resume button. It uses the existing `useReasonDialog` with the typed confirmation and a consequence text.
- **Workspace features table:** one state badge per feature (On / Trial until… / Off / Suspended / Trial ended / Not built). Each row has a labelled Change button that opens a dialog with feature, status, trial end date and a required reason. The table scrolls horizontally inside its container on a phone, like the Email domains list.
- **Messages:** the API answers with codes; the texts live in the component.
- **Other screens:** the existing tenant Modules screen on the tenant page also shows and switches the five keys (same audited path).

### Routes

| Route | Auth | Notes |
|---|---|---|
| `GET /api/platform-admin/communications/gates` | Super Admin + saved membership | Stop, catalogue, every workspace (max 500) |
| `PATCH …/gates/[tenantId]` | same + write limit | `{featureKey, status, reason, trialEndsAt?}`; only the five module keys; reason required; `setTenantModuleStatus` (TENANT_MODULE_CHANGED with the reason) |
| `GET \| PUT …/emergency-stop` | same (+ write limit on PUT) | See above |
| `GET /api/communications/entitlements` | `requireInternalUser` (no partners) | `{paused, features[{key, name, description, state, trialEndsAt}], actions{…: {allowed, code?}}}`. The workspace comes from the session. No internal reason, actor or Super Admin note is returned |

All answers are `no-store`. Unknown failures are logged as an operation, an error class and a SQLSTATE only.

## 4. Where the claim half must hook in (exact)

**Function to call:** `checkTenantCommunicationGate(tx, tenantId, entryPoint, now)` from `src/lib/server/comm-gates.ts`. It runs one SQL statement on the caller's connection (stop, tenant status, Communications entitlements, domain switch). That works on both the owner and the restricted worker transaction. The underlying pure function is `decideTenantCommunicationGate(snapshot, { features, now })` in `src/lib/communication-gates/registry.ts`.

**Place:** `src/lib/server/comm-rows.ts`, function **`tenantEligibility(tx, row, settings)`**, as its **first statement**, before the existing `tenantIsActive` check (the gate already covers tenant-active, platform safety first):

```ts
const gate = await checkTenantCommunicationGate(tx, row.tenantId, entryPointOf(row), new Date(row.dbNow));
if (!gate.ok) return { ok: false, code: gate.contractCode, action: gate.action };
```

- `gate.contractCode` is a contract code (`FEATURE_DISABLED` or `FORBIDDEN`) and `gate.action` is `HOLD` or `CANCELLED`, exactly the `Ineligible` shape. `writeIneligible` then gives a HOLD back (QUEUED, attempt released, +60 s) or closes the row.
- Use `new Date(row.dbNow)` (the database clock) so trial expiry agrees with the lease clock.
- `tenantEligibility` is called by **both** `claimTenant` (claim) and `checkCommEligibility` (the service's recheck immediately before each send) in `comm-claims.ts`. One hook therefore covers "at claim" and "in the service before each send" (P2_PLAN §7.3).
- **`entryPointOf(row)` does not exist yet.** WP-J writes each tenant intent with its entry point. The proposed mapping from `sourceType` is MANUAL → `INDIVIDUAL`, BULK → `BULK`, AUTOMATION → `WORKFLOW`, API_KEY → `API`, MARKETING_CAMPAIGN → `CAMPAIGN`. An unknown value must fail closed (refuse), not default to INDIVIDUAL.
- **Optional, not required for correctness:** in `comm-claims.ts` `tenantCandidates`, add `and not exists (select 1 from "CommunicationEmergencyStop" s where s.id = 'singleton' and s.active)` (or `EMERGENCY_STOP_ACTIVE_SQL` from `comm-emergency-stop.ts`) to the `due` CTE. Claims then don't lock and hold rows every tick during a stop.
- **Enqueue half for WP-J:** the new `POST /api/communications/messages` policy function must call `assertCommunicationAction(user, "communication.send" | "bulk_send" | …, { client: tx, recordModule })` inside the intent transaction, before reserving credits. API-key callers need an API_KEY actor variant, which is a small addition there.
- **Platform intents (`platformEligibility`) must never call the gate (D23).**
- **Contract code for the stop:** the stop maps to contract code `FEATURE_DISABLED` + HOLD, because `packages/communication-contracts/src/errors.ts` has no "paused" code. If the owner wants a distinct code on held rows, add one (for example `PLATFORM_PAUSED`) to the contracts package in WP-J. It was not changed here, under the no-touch rule.

## 5. Test results (Node 24.24.0)

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| eslint on the 22 new or changed files | exit 0, 0 problems |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (no new setting; 64 CRM + 28 service settings documented) |
| WP-A tests + `tests/log-redaction-guard.test.ts` + affected suites (module-availability, module-entitlements, module-gate-audit, platform-audit, marketing module gate, partners, self-learning-scoring) | 12 files, 103 tests passed |
| `npx vitest run` (full) | First run: 7 failures, all caused by this change and fixed (3 suites matched the literal `select status from "TenantModuleEntitlement"`, which is now kept for non-Communications keys; 1 expected list gained the campaigns hook). **Final run: 463 files passed, 1 failed, 8 skipped; 5,850 tests passed, 1 failed.** The one failure is `tests/communication-contracts.test.ts` (import boundary: a comment in `packages/communication-contracts/src/provisioning.ts` is read as an import). That file was changed by another agent at 22:57, during this run; this slice does not touch the package |
| `scripts/comm-gates-smoke.ts` on disposable PG16.14 (`…/scratchpad/wpa-pg`, port 55531, `unix_socket_directories=''`, loopback, SCRAM) | **PASS** in both modes; generated DB/role count after cleanup **0:0**; no secret in the log; cluster stopped and deleted |

**What the smoke proves:**
- **Migration and roles:**
  - the chain below 0179 is bootstrapped with `BASE_SCHEMA_SQL_PATH=…/db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, with `DATABASE_URL`/`DIRECT_DATABASE_URL` explicit and **asserted** (loopback, the cluster's port, the generated database);
  - the database is hardened (`harden-db-roles.sql`);
  - **0179 is applied by the non-superuser, non-CREATEROLE, non-BYPASSRLS owner** (`--upgrade`); the database is still **HARDENED** afterwards and a rerun skips it;
  - the owner owns the new table.
- **Schema:**
  - the five catalogue rows exist and no entitlement row is written;
  - the singleton can't be deleted, truncated, duplicated or activated without who/when/why;
  - the trigger function is hardened;
  - the policy is SELECT-only.
- **Row security** (generated restricted login): the stop is readable with and without a workspace, and the update affects 0 rows.
- **Service, run twice:** with `ENFORCE_TENANT_RLS=false` (owner pool) and `=true` (restricted runtime pool; `current_user` asserted to be the runtime login):
  - **defaults:** missing row = off (Marketing still on); the claim gate says FEATURE_DISABLED/CANCELLED; the tenant read is all off;
  - **switching features:**
    - bulk is refused without its parent, and the parent can't be switched off under an enabled child (dependency);
    - campaigns give FEATURE_UNAVAILABLE;
    - a forged `isPlatformAdmin` gives FORBIDDEN;
    - each change is in TenantModuleAuditLog and PlatformAuditLog `TENANT_MODULE_CHANGED` with its reason;
    - the other workspace is untouched;
  - **trial:** a TRIAL past its end gives TRIAL_EXPIRED inline, while storage still says TRIAL (no job ran);
  - **permissions:** a read-only role can't `send`; a workspace admin can;
  - **stop, start:**
    - a forged admin gets FORBIDDEN, a stale version SETTINGS_CHANGED, a repeat STOP_UNCHANGED;
    - start is audited `COMMUNICATION_EMERGENCY_STOP_STARTED` with before/after, actor and request id;
  - **stop, while active:**
    - the claim gate gives COMMUNICATIONS_PAUSED/HOLD and the tenant read shows `paused`;
    - the API half refuses `send` but allows `sender.manage`;
    - a **real enqueue** gives SUPPRESSED with event reason `COMMUNICATIONS_PAUSED`;
    - the **real B10 worker** leaves a QUEUED row untouched (attempts 0);
  - **stop, lift:** audited LIFTED; the worker picks the held row up (attempts 1); the message refused during the stop stays SUPPRESSED.

**Unit and route tests cover:**
- 401/403 on every Super Admin route (signed out, tenant user, revoked saved membership), 429 rate limit, no-store;
- strict bodies (extra fields 400);
- wrong confirmation, short reason, stale version, no-op;
- the audit row joining the stop transaction, with the lock taken before the update;
- feature changes: reason required; non-Communications and domain keys refused; error mapping (unbuilt 409, dependency 409 with explanation, unknown workspace 404);
- the tenant read: partner 403, signed-out 401, no workspace 400, no internal reason in the body;
- the pure gate order (stop → tenant → features) and the entry points;
- inline trial; F13 default per key; action permission mapping;
- enqueue SUPPRESSED, no fallback, no allowance used, read on the caller's transaction;
- worker: no claim while stopped, and release when the stop starts between claim and send;
- static UI render.

## 6. Not done / not validated

- **The claim half** (§4) is not wired. The **service process itself** has no direct stop check: it relies on the claim/eligibility operations, which will carry the gate once §4 is applied. `COMM_TENANT_SEND_ENABLED` (service env) stays the independent kill switch for the service.
- **Export, file and realtime enforcement** (P2_PLAN §7.3 "export, file and realtime paths") are not done: those paths don't exist yet for Communications (WP-K/WP-L/WP-M). `assertCommunicationAction(…, "communication.report.export")` is ready for them.
- **Alerts:** the stop is audited, but no notification or alert is sent to other platform admins or tenant admins when it starts (spec T26 "appropriate alerts"). Recommended follow-up: a platform alert via `enqueuePlatformAlert`.
- **Queued messages are held, not cancelled, during a stop.** If the stop was for bad content, the queued rows still go out after the lift. There is no "cancel queued tenant messages" option. That would be an owner decision.
- **The UI was not run in a browser.** Only static render tests ran: no dev server, no keyboard or focus run-through, no real phone viewport.
- **Grants for the restricted-login release (B2-6):** the runtime login needs `SELECT` on `CommunicationEmergencyStop` only. RLS refuses writes anyway; granting only SELECT is cleaner. The catalogue and entitlement tables are unchanged.
- **Rollback image:** the previous CRM image doesn't know the per-key default, so its module screens would show the five keys as enabled while no rows exist. Nothing sends through them in that image, so this is cosmetic. It also ignores the stop table, so the stop has no effect if the image is rolled back.
- **Records:** this folder's HANDOFF/LEDGER and the P0 PROGRESS/TRACEABILITY were not updated (instruction: the coordinator owns them). Suggested TRACEABILITY notes: D23 and D09 (stop), partial; T02/T26/T30 parts locally tested, claim half open.

## 7. Engineering choices (recorded; object if needed)

1. **Existing module catalogue, with a per-key default**, instead of a separate settings table like the domain slice. The spec says the existing registries are canonical, and this reuses trials, dependencies, bundles, the emergency CLI and the audit. The domain key stays in its own table because it carries the limit.
2. **Stop at enqueue = SUPPRESSED with a reason, not an exception.** Many callers enqueue inside record transactions (for example inbound case acknowledgements); throwing there would break CRM writes during a stop.
3. **Feature off or trial ended = CANCELLED at claim; stop or suspended workspace = HOLD.** This matches the P1 `FEATURE_DISABLED` cancel convention and comm-rows' suspended-workspace HOLD. Spec §4 says "cancels/holds queued jobs by policy"; the owner may prefer HOLD for disabled features.
4. **`bulk_send` = workspace admin** until Q7 / WP-J (fail closed).
5. Inline trial expiry applies only to the Communications keys. Other modules keep the job-only behaviour, so this change doesn't move their semantics.
