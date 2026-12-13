# B21: durable platform-wide audit trail (design for approval)

**Status (13 December 2026): design only, awaiting owner approval.** Nothing in this document is implemented. No table, trigger, grant, route, writer, test or migration exists because of it, and no existing source, test, script, configuration or document was edited while writing it. It answers the P0 group 1 item "platform-wide audit … needs its own design decision" ([handoff §8](AGENT_HANDOFF.md#8-p0-exit-and-later-phase-dependencies)) and the P1 hard entry criterion **E1-G1** ([P1 plan §3, §12](../communications-p1/P1_PLAN.md)). The [approved specification](../Unnatify_Communications_Engineering_Spec.md) is the authority: §4 ("Super Admin changes audited with before/after, reason, actor and time"), D09, D23, T26 and T30. All D01–D23 and T01–T30 stay mandatory.

Related records: [B08 password writes](B08_PASSWORD_WRITE_CONTRACT.md) (the null-platform audit gap), [B09-A module](B09_PLATFORM_MODULE_CONTRACT.md), [B09-B provisioning](B09_TENANT_PROVISIONING_CONTRACT.md), [B09-C bootstrap](B09_PLATFORM_BOOTSTRAP_CONTRACT.md), [B09-D emergency](B09_EMERGENCY_CONTROL_CONTRACT.md), [shared audit/notification writers](NOTIFICATION_AUDIT_WRITE_CONTRACT.md), [permission matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md), [approved G2 design](G2_SERVICE_PRINCIPAL_DESIGN.md), [P1-4 auth/system templates](../communications-p1/p1-4-auth-system-templates.md).

## 1. The problem in one paragraph

Every audit row the CRM can store today belongs to one tenant. `AuditLog."tenantId"` is `NOT NULL` with a foreign key to `Tenant` ([base-schema.sql:400-413](../../db-bootstrap/base-schema.sql), FK at :4568-4570), and the only writer, `writeAuditRow`, refuses a missing tenant up front ([audit-write.ts:26](../../src/lib/server/audit-write.ts)). Platform administrators are normally users with **no tenant** (bootstrap creates them that way, [auth-admin-postgres.ts:225-275](../../src/lib/repositories/auth-admin-postgres.ts)). As a result, their own security events are never recorded. Many of their actions on tenants are dropped silently, or fail after the change has already been saved. Global settings changes leave no trace. The platform admin "Audit logs" page is always empty. P1 adds platform-scope email intents and Super Admin switches that the spec requires to be audited. This design adds one append-only platform audit table, one writer, one read endpoint and a test plan.

## 2. Inventory: platform and null-tenant actions today

Legend: **None** = nothing records the action. **Dropped** = an audit call exists but cannot persist for a null-tenant platform admin, and the error is swallowed. **Breaks** = the audit call cannot persist, the error is *not* swallowed, and it is thrown after the business change has committed. **Partial** = recorded somewhere, but not with actor/before/after/reason in an immutable platform record.

"Dropped/Breaks" come from source inspection of the current working tree. These failures were **not** reproduced dynamically for this design; the implementation slice must reproduce each one before fixing it (house rule). The mechanism is the same in every case: the caller passes `{ id: platformAdminId, tenantId: <target> }` without `isPlatformAdmin`. `writeAuditRow` then requires the actor to be a saved user *of the target tenant* ([audit-write.ts:49](../../src/lib/server/audit-write.ts)), gets zero rows and throws `AUDIT_ACTOR_SCOPE_INVALID` (:55). Existing smokes pass only because they use an actor who belongs to the target tenant (for example [tenant-suspend-audit-smoke.ts:39-46](../../scripts/tenant-suspend-audit-smoke.ts)).

### 2.1 Authentication of platform (null-tenant) accounts

| Action | Where | Audit today | Evidence |
|---|---|---|---|
| Platform admin sign-in success | `POST /api/auth/login` → `issueSessionForUser` | **Partial**: a `UserSession` row (IP, user agent, created time), which is mutable (`revokedAt`, `lastActiveAt`). No audit row for anyone | [0076 migration](../../migrations/0076_session_device_management.sql) |
| Sign-in failure | `logLoginFailure` | **None** for null-tenant users: returns early when `tenantId` is null | [login/route.ts:26-37](../../src/app/api/auth/login/route.ts) |
| Suspicious new-IP sign-in | `checkSuspiciousLogin` | **Dropped** (notification sent; audit throws `TENANT_CONTEXT_REQUIRED`, swallowed) | [password-policy.ts:303-322](../../src/lib/server/password-policy.ts) |
| MFA enrol / disable / verify / fail / replay / backup codes | `mfa.ts` | **Dropped** for null-tenant users (all `.catch(() => undefined)`) | [mfa.ts:153, 168, 196, 200, 203, 227](../../src/lib/server/mfa.ts) |
| Password reset, expired-password change, self-service change (B08) | `applyNewPassword` → `auditPasswordChange` | **None**, deliberately skipped: "a platform-wide auth audit domain remains a separate gap" | [password-policy.ts:159-163](../../src/lib/server/password-policy.ts); [B08 limits](B08_PASSWORD_WRITE_CONTRACT.md#limits-and-remaining-architectural-decisions) |
| Password reset requested | `requestPasswordResetByEmail` | **Dropped** for null-tenant users | [password-policy.ts:259](../../src/lib/server/password-policy.ts) |
| First platform admin bootstrap (B09-C) | `POST /api/auth/bootstrap` → `bootstrapPlatformAdmin` | **None** | [auth-admin-postgres.ts:225-275](../../src/lib/repositories/auth-admin-postgres.ts); [B09-C](B09_PLATFORM_BOOTSTRAP_CONTRACT.md) "No new AuditLog domain was added" |

### 2.2 Platform admin actions on a tenant

| Action | Where | Audit today | Evidence |
|---|---|---|---|
| Tenant suspend / reactivate | `setTenantStatusForPlatformAdmin` | **Breaks**: `Tenant` status (and campaign pauses) are committed by separate statements, then the `TENANT_SUSPENDED`/`TENANT_REACTIVATED` audit throws, so the route answers 500 although the tenant is suspended | [admin.ts:266-314](../../src/lib/server/admin.ts) (actor at :288, audit at :299-313); status update [auth-admin-postgres.ts:821-832](../../src/lib/repositories/auth-admin-postgres.ts); route [suspend/route.ts:34-40](../../src/app/api/platform-admin/tenants/%5Bid%5D/suspend/route.ts) |
| Impersonation start | `impersonateTenantUser` | **Dropped** (`IMPERSONATE`, swallowed). The reason is also kept on `UserSession` | [admin.ts:340-386](../../src/lib/server/admin.ts) |
| Impersonation exit | `exit-impersonation` route | **Partial**: only `UserSession.revokedReason = IMPERSONATION_EXIT` | [exit-impersonation/route.ts:33](../../src/app/api/platform-admin/exit-impersonation/route.ts) |
| Impersonation review | `markImpersonationSessionReviewed` | **Partial**: overwrites `UserSession.reviewedAt/By/Note` | [sessions.ts:241-249](../../src/lib/server/sessions.ts) |
| Tenant provisioning (B09-B) | `POST /api/platform-admin/tenants` → `createTenantWithAdmin` | **Partial**: per-module `TenantModuleAuditLog` rows with the creator, in the same transaction; nothing for the tenant itself, its limits or its admin user | [auth-admin-postgres.ts:741-807](../../src/lib/repositories/auth-admin-postgres.ts) |
| Module PATCH, legacy feature flags, access approve/decline (B09-A) | `withPlatformModuleTransaction` → `writeEntitlement` | **Partial**: `TenantModuleAuditLog` (tenant-scoped RLS, fixed action list, reason, `performedBy`, no before/after, no request ID) in the same transaction | [module-entitlements.ts:225-228](../../src/lib/server/module-entitlements.ts); [module-access.ts:98-141](../../src/lib/server/module-access.ts); [0037](../../migrations/0037_module_entitlements.sql) |
| Emergency module suspend/lift (B09-D, CLI) | `module-emergency.ts` | **Partial**: global `ModuleEmergency` (mutable: lift fields updated, empty record **deleted**) plus per-tenant `ModuleEmergencyTenant` and `TenantModuleAuditLog` | [module-emergency.ts:167-249](../../src/lib/server/module-emergency.ts) (insert :181-185, delete :234-236); [0122](../../migrations/0122_module_emergency_suspension.sql) |
| Workspace sign-in networks | `PUT /api/platform-admin/security/policy/[tenantId]/networks` | **Breaks**: the policy is saved, then the uncaught audit throws, and the route answers 500 | [networks/route.ts:37-38](../../src/app/api/platform-admin/security/policy/%5BtenantId%5D/networks/route.ts) |
| Tenant security policy (incl. MFA enforcement) | `updateSecurityPolicy(tenantId)` | **None** | [security-policy.ts:140-171](../../src/lib/server/security-policy.ts) |
| Usage limits | `setTenantUsageLimits` | **None** (`updatedBy` column only) | [usage-limits.ts:51-75](../../src/lib/server/usage-limits.ts) |
| Retention policy, retention enforcement run | `retention/*` routes | **None**. Enforcement itself **deletes** tenant `AuditLog` rows past the tenant's window | [retention.ts:11-16](../../src/lib/server/retention.ts); [retention-postgres.ts:117-119](../../src/lib/repositories/retention-postgres.ts) |
| Environment, maintenance banner | `changeTenantEnvironment`, `upsertTenantMaintenanceBanner` | **None** | [auth-admin-postgres.ts:882, 893](../../src/lib/repositories/auth-admin-postgres.ts) |
| Demo data seed / reset | `demo-data/*` routes | **None** for the operation (created records get their own tenant audits) | [demo-data-postgres.ts:52, 98](../../src/lib/repositories/demo-data-postgres.ts) |
| Marketplace platform actions (suspend app, rotate secret, approve/reject version, unpublish, trust level, block/unblock tenant, approve/reject platform permissions) | `marketplace-postgres.ts` | **Dropped**: actor passed without `isPlatformAdmin`, and some with `app?.tenantId` possibly null | [marketplace-postgres.ts:816, 827, 1100, 1130, 1172, 1196, 1212, 1231, 1248, 1258](../../src/lib/repositories/marketplace-postgres.ts) |
| Privileged-action requests for platform actions (`TENANT_SUSPEND`, `TENANT_UNSUSPEND`, `IMPERSONATION_START`; `tenantId` null) | `privileged-actions.ts` | **Dropped**: null-tenant requester/approver; `PrivilegedActionRequest` row itself is mutable status | [privileged-actions.ts:86, 200, 228](../../src/lib/server/privileged-actions.ts); [0080](../../migrations/0080_privileged_action_controls.sql) |

### 2.3 Global platform state

| Action | Where | Audit today | Evidence |
|---|---|---|---|
| Platform security settings (privileged-action approval switch) | `updatePlatformSecuritySettings` | **None** (`updatedBy` overwritten) | [privileged-actions.ts:62-70](../../src/lib/server/privileged-actions.ts) |
| Global default security policy (`tenantId = global`) | `updateSecurityPolicy("global")` | **None** | [security-policy.ts:140-171](../../src/lib/server/security-policy.ts) |
| Module bundles | `saveModuleBundle` | **None** (`updatedBy` overwritten) | [module-access.ts:150-176](../../src/lib/server/module-access.ts) |
| `PlatformAdmin` membership create / deactivate / delete | Bootstrap only in the app; otherwise [ensure-platform-admin.js:85](../../scripts/ensure-platform-admin.js) or direct SQL | **None**. There is no app UI or API for membership changes, so the most sensitive change happens out of band | [base-schema.sql:1562-1570](../../db-bootstrap/base-schema.sql) |
| A03 platform alerts (usage/trial notices to platform admins) | `enqueuePlatformAlert` → `processPlatformAlerts` | Not an administrative action. The durable record is the `DomainEventOutbox` event plus delivered notices. **Out of scope** for platform audit | [platform-alert-outbox.ts:18, 147](../../src/lib/server/platform-alert-outbox.ts); [B04](B04_PLATFORM_ALERT_OUTBOX_DESIGN.md) |

### 2.4 Readers and future P1 actions

- **Platform audit page is always empty.** `/platform-admin/audit-logs` calls `/api/audit-logs` ([page.tsx:80](../../src/app/platform-admin/audit-logs/page.tsx)). For a null-tenant admin, `listAuditLogsForTenant` filters `"tenantId" is null` ([crm.ts:524-527](../../src/lib/server/crm.ts)), which can never match a `NOT NULL` column.
- **Future P1 platform intents** ([P1 plan §2, §7, §12](../communications-p1/P1_PLAN.md); [p1-4 4.2, 4.7](../communications-p1/p1-4-auth-system-templates.md)):
  - `PlatformMessageIntent` creation for platform users (reset, MFA notice, invite per Q6);
  - `PlatformCommunicationSettings.systemEmailRoute` and canary-list changes;
  - manual resolution of `UNKNOWN_ACCEPTANCE`.

  All of them need this writer.

## 3. Requirements

Each requirement is derived from the spec or an existing contract.

| # | Requirement | Source |
|---|---|---|
| R1 | Each row records **who** (real actor, or a named non-person actor), **what** (stable action code and target), **when** (database clock), **before/after** (redacted) and **reason** where the action needs one | Spec §4; P1-4.7 |
| R2 | **Scope:** actions by platform actors on any target; auth/security events whose subject is a null-tenant account; global configuration; platform membership. Ordinary tenant users' actions stay in tenant `AuditLog` | P1 plan §12; B08 limits |
| R3 | **Append-only.** No UPDATE/DELETE/TRUNCATE through the application, enforced in the database, not only in TypeScript. Tamper evidence proportionate to the current credential model (`crm_app` is superuser until the hardening release) | Matrix row 80 ("never generic platform … audit actor impersonation"); G2 decision 3 |
| R4 | **Same transaction as the action**, so a failed audit rolls the action back, except for listed exceptions (§6.3) | NOTIFICATION_AUDIT_WRITE_CONTRACT "never silently retries"; B08/B09 atomicity |
| R5 | **Readers:** active platform admins only. Tenants never see platform rows or other tenants' rows. The restricted tenant runtime role has no SELECT | Spec §4; matrix §3 |
| R6 | **No secrets in snapshots:** no password/hash, reset/invite/OTP token, MFA secret or backup code, API/connector/signing secret, sealed payload or provider credential | Spec §4, §17 "Do not store raw OTP, reset tokens, provider secrets" |
| R7 | **Works under restricted execution** (`ENFORCE_TENANT_RLS=true`) and legacy owner mode. No third pooled connection while two are held. No callable public-schema SECURITY DEFINER (B06 guard) | [runtime-role.ts:27-31](../../src/lib/db/runtime-role.ts); B08/B09 pool tests |
| R8 | **`comm_service` cannot write or read it.** CRM writes it while handling signed operations and admin actions | G2 §4.2 "never writes … AuditLog" |
| R9 | **Retention independent of tenant retention.** Tenant retention must never delete platform evidence. Platform audit outlives tenant offboarding | [retention-postgres.ts:117-119](../../src/lib/repositories/retention-postgres.ts) |
| R10 | **Performance:** one indexed INSERT per action. Bounded keyset reads. No global lock on the write path | Spec §5 "keyset pagination and bounded filters" |
| R11 | **Actor verification:** a supplied flag or ID is not authority. Recheck saved active membership, as `requireSavedPlatformAdmin` does | [platform-actor.ts](../../src/lib/server/platform-actor.ts); B09-A |

## 4. Options

### (a) Extend `AuditLog` with a scope column and a guarded null-tenant branch

Make `tenantId` nullable, add `scope` (`TENANT`/`PLATFORM`), and branch in `writeAuditRow`.

- For: one table, one reader, and the existing review/comment UI.
- Against:
  - It relaxes a NOT NULL that every one of ~229 writer call sites and many readers assume, and B08/NOTIFICATION_AUDIT_WRITE_CONTRACT explicitly said "do not relax the schema".
  - `AuditLog` is **mutable by design**: review status/assignee ([audit-review.ts:50](../../src/lib/server/audit-review.ts)), legal hold (:60), anomaly flags ([leads-postgres.ts:293](../../src/lib/repositories/leads-postgres.ts)), plus `AuditLogComment` with cascade delete. An immutability trigger would need column exceptions that weaken it.
  - Tenant retention deletes `AuditLog` rows.
  - The tenant RLS policy ([0103:92-96](../../migrations/0103_rls_policies_remaining_tables.sql)) would need a second meaning for null rows.
  - Highest blast radius and weakest immutability.

### (b) Separate `PlatformAuditLog` table (recommended)

A new append-only platform table with its own writer and reader.

- For:
  - No change to tenant audit semantics or its ~229 callers.
  - Immutability is clean, because nothing legitimately updates it.
  - The table has its own retention.
  - It has no tenant-readable path.
  - Restricted tenant transactions can be given INSERT-only rights for their own target tenant.
  - It matches how P1 already plans `PlatformMessageIntent` ("a platform table like `PlatformAdmin`").
- Against: platform admins have a second log to look at, and the tenant-visible copy of some actions stays in `AuditLog` (§6.4).

### (c) Reuse module lifecycle tables (`TenantModuleAuditLog`, `ModuleEmergency`)

- Against:
  - `TenantModuleAuditLog` requires a tenant, a module key FK and a fixed action list, and has no before/after or request ID.
  - `ModuleEmergency` is updated and deleted.
  - Neither can hold authentication, global settings or membership events.
- Verdict: these tables stay as module state/history. They are not the platform audit.

### Cross-cutting choices

| Topic | Options | Recommendation |
|---|---|---|
| Immutability | Privileges only; trigger blocking UPDATE/DELETE/TRUNCATE; both | **Trigger plus privileges.** Privileges alone **cannot work today**: the migration runner grants the app role SELECT/INSERT/UPDATE/DELETE on *all* public tables after every run and sets default privileges ([db-migrate-local.js:59-68, 179](../../scripts/db-migrate-local.js)). A REVOKE inside a migration is undone at the end of the same run. Mark the trigger `ENABLE ALWAYS` so `session_replication_role = replica` does not skip it. The runner must later revoke UPDATE/DELETE/TRUNCATE on this table after its blanket grant (§8) |
| Hash chaining | None; per-row hash; chained hash; chain plus external anchor | **Not in v1** (owner question 2). A chain needs one global serialization point held until commit. Long provisioning/emergency transactions would then block every platform action, and unauthenticated reset requests could contend on it. The restricted role would also need to read the previous row (a SELECT grant or a definer). A chain stored inside the same database does not stop a superuser who recomputes it; only an external anchor does. v1 relies on the trigger, the `dbRole` stamp (below) and off-host encrypted backups (group 6). The owner can add chaining later without changing old rows |
| Composition with B08/B09 transactions | Separate connection; same client | **Same client.** The writer takes the caller's `Queryable`, exactly like `writeAuditRow` with a client. Restricted clients get INSERT only, limited by RLS to their own target tenant. Owner clients write global rows (§6.2) |

## 5. Recommended design

### 5.1 Schema (described; migration number chosen at implementation)

Table `public."PlatformAuditLog"`, a platform table (like `PlatformAdmin`): **no tenant column semantics, no tenant SELECT policy.**

| Column | Type / rule | Meaning |
|---|---|---|
| `id` | text PK, generated by the writer (UUID) | No `RETURNING` needed (restricted role has no SELECT) |
| `occurredAt` | timestamptz NOT NULL; the trigger **always overwrites** it with `clock_timestamp()` | Callers cannot backdate |
| `actorType` | text NOT NULL, check in `PLATFORM_ADMIN`, `USER`, `ANONYMOUS`, `SYSTEM`, `BOOTSTRAP`, `DATABASE` | `USER` = a platform-scope account acting on itself (password/MFA). `ANONYMOUS` = an unauthenticated request (forgot-password). `SYSTEM` = a named CRM job. `DATABASE` = a direct SQL change caught by the membership trigger |
| `actorUserId` | text NULL, FK `User(id)` ON DELETE RESTRICT | Required (check) for `PLATFORM_ADMIN` and `USER`. Null for `SYSTEM`/`ANONYMOUS`/`DATABASE`. Users are soft-deleted, so RESTRICT keeps attribution |
| `actorPlatformAdminId` | text NULL, no FK | Membership row ID at the time of the action (`PlatformAdmin` rows can be deleted) |
| `actorLabel` | text NULL, ≤ 200 | Job name for `SYSTEM`, `session_user` for `DATABASE`. Never an email or secret |
| `channel` | text NOT NULL, check in `HTTP`, `CLI`, `JOB`, `SETUP`, `SQL` | How the action arrived |
| `action` | text NOT NULL, check format `^[A-Z][A-Z0-9_]{2,79}$` | Stable code from the code registry (§5.2). The DB checks only the format, so a new action needs no migration |
| `outcome` | text NOT NULL default `SUCCEEDED`, check in `SUCCEEDED`, `DENIED`, `FAILED` | Denied/failed security events (sign-in failure, refused privileged action) |
| `targetType` | text NOT NULL | For example `TENANT`, `USER`, `PLATFORM_SETTINGS`, `MODULE_EMERGENCY`, `PLATFORM_MESSAGE_INTENT` |
| `targetId` | text NULL | |
| `targetTenantId` | text NULL, **no FK** | The tenant affected, if any. No FK, so audit outlives tenant deletion |
| `reason` | text NULL, ≤ 2000 | Required per action by the registry (DB cannot know which) |
| `before`, `after` | jsonb NULL, each `pg_column_size` ≤ 16 KB (check) | Redacted allowlisted snapshots (§5.2) |
| `metadata` | jsonb NULL, ≤ 8 KB | Correlation such as `privilegedActionRequestId`, `tenantAuditLogId`, `emergencyId`, outcome counts |
| `requestId` | text NULL | From tenant-context `requestId` |
| `sourceIp` | text NULL, ≤ 64, validated by the writer | Auth events only |
| `dbRole` | text NOT NULL; the trigger sets it to `current_user` | Records which database role inserted the row. Rows from the restricted tenant role can only be tenant-target rows (RLS), so a forged global row would be visible as such |
| `schemaVersion` | smallint NOT NULL default 1 | |

**Indexes:**
- `(occurredAt desc, id desc)` for the default keyset listing;
- `(targetTenantId, occurredAt desc, id desc)` where `targetTenantId` is not null;
- `(actorUserId, occurredAt desc, id desc)` where `actorUserId` is not null;
- `(action, occurredAt desc, id desc)`.

No partitioning: the volume is administrator actions plus platform-account auth events, well below the measured-need threshold (spec §5).

**Triggers and functions.** All are SECURITY INVOKER with fixed `search_path = pg_catalog, public, pg_temp`, and EXECUTE is revoked from PUBLIC. That keeps them outside the B06 callable-definer guard, which flags only executable `prosecdef` routines.
1. `BEFORE INSERT` (row): sets `occurredAt := clock_timestamp()` and `dbRole := current_user`.
2. `BEFORE UPDATE OR DELETE` (row) and `BEFORE TRUNCATE` (statement): raise `PLATFORM_AUDIT_APPEND_ONLY`. All three are `ENABLE ALWAYS`.
3. On `PlatformAdmin`, `AFTER INSERT OR UPDATE OR DELETE` (row): inserts `PLATFORM_ADMIN_MEMBERSHIP_CHANGED`, with before/after of `isActive`, `canImpersonate`, `permissions` and `userId`.
   - Actor: transaction-local `app.audit_actor_type` / `app.user_id` when the CRM path sets them (bootstrap sets `BOOTSTRAP`).
   - Otherwise actor `DATABASE`, channel `SQL`, `actorLabel = session_user`.
   - This catches the out-of-band membership changes in §2.3. Only owner-level roles can modify `PlatformAdmin`, and those roles can also insert here.

**Row security.** Enable RLS (not FORCE, so the owner/legacy path writes global rows):
- one policy `FOR INSERT WITH CHECK ("targetTenantId" = nullif(current_setting('app.tenant_id', true), '') AND "actorType" = 'PLATFORM_ADMIN')`;
- **no SELECT/UPDATE/DELETE policy.**

A restricted tenant transaction can therefore insert only a platform-admin row about its own current target tenant, and can never read the table. A blank or foreign scope fails.

**Grants:**
- restricted tenant runtime role: `INSERT` only. Explicit, like the fixture grants in [communications-p0-isolation-check.ts:70](../../scripts/communications-p0-isolation-check.ts), and listed for the hardening release;
- `crm_app` after hardening: `INSERT, SELECT`;
- `comm_service`: nothing (it already has no `public` USAGE, G2 §3).

### 5.2 Writer API

New module (for example `src/lib/server/platform-audit.ts`). Shape, in words:

`writePlatformAuditRow(client, { actor, action, target, before?, after?, reason?, outcome?, channel, requestId?, sourceIp?, metadata? }) → id`

- `client` is **required.** The row joins the caller's transaction. There is no hidden standalone pool write.
- `actor` is one of:
  - `{ kind: "PLATFORM_ADMIN", userId }`
  - `{ kind: "USER", userId }`
  - `{ kind: "ANONYMOUS" }`
  - `{ kind: "SYSTEM", job }`
  - `{ kind: "BOOTSTRAP", userId }`
- `target` = `{ type, id?, tenantId? }`.
- A second entry point, `writePlatformAuditStandalone(entry)`, opens its own short owner transaction. It is used only for the exceptions in §6.3 (events with no surrounding transaction, or denials after rollback).

Behavior, in order:

1. **Registry check.** A code constant maps each action to:
   - allowed actor kinds;
   - whether a reason is required;
   - whether `target.tenantId` is required or forbidden;
   - whether it may run on a tenant-scoped client;
   - an **allowlist of snapshot fields.**

   Unknown action → `PLATFORM_AUDIT_ACTION_UNKNOWN`. Missing required reason → `PLATFORM_AUDIT_REASON_REQUIRED` (routes map this to 400 before any write).
2. **Redaction.** Keep only allowlisted fields of before/after. Then apply a global deny pattern as a backstop: keys matching password, hash, token, secret, key, mfa, backup, otp, sealed, credential, authorization or cookie are removed. Enforce the 16 KB/8 KB caps. Values are never logged.
3. **Actor verification.**
   - `PLATFORM_ADMIN`: `requireSavedPlatformAdmin(actor, legacyMode ? client : undefined)`. In legacy mode this reuses the held owner client, so two held connections never need a third (the `writeAuditRow` precedent at [audit-write.ts:31-37](../../src/lib/server/audit-write.ts)). In restricted mode it is the existing bounded CRM system read.
   - `USER`: the saved user exists, is active and not deleted, and has a null tenant. B08 has already locked it on the same client.
   - `SYSTEM`: only registered job names, and only for actions marked system-allowed.
   - `BOOTSTRAP`: only `PLATFORM_BOOTSTRAP_COMPLETED`.
4. **Scope check on the client** (the `enqueuePlatformAlert` pattern, [platform-alert-outbox.ts:20-22](../../src/lib/server/platform-alert-outbox.ts)). Read `app.tenant_id` on the client:
   - non-empty: it must equal `target.tenantId`, and the action must be tenant-client-allowed;
   - empty: this is a platform/owner client.

   Under enforcement, RLS is the second boundary.
5. **INSERT without RETURNING.** Any error propagates, so the caller's transaction rolls back. The function never retries on another pool.

**Callers that adopt it** (all in the P0 implementation slice unless marked P1):

| Caller | Client | Action codes (examples) |
|---|---|---|
| B08 null-tenant password changes (`auditPasswordChange` else-branch) | Existing private platform owner client | `PLATFORM_PASSWORD_RESET`, `PLATFORM_PASSWORD_CHANGED`, `PLATFORM_PASSWORD_EXPIRED_CHANGED` |
| Password reset requested (null-tenant subject) | Standalone today. **P1-4.2** moves it onto the token+intent transaction | `PLATFORM_PASSWORD_RESET_REQUESTED` (actor `ANONYMOUS`, target the user) |
| Sign-in success/failure, MFA events, suspicious IP for null-tenant users | Standalone (§6.3) | `PLATFORM_SIGN_IN`, `PLATFORM_SIGN_IN_FAILED`, `PLATFORM_MFA_ENROLLED`, … |
| Bootstrap (B09-C) | Existing private owner transaction. Sets `app.audit_actor_type = BOOTSTRAP` so the membership trigger attributes correctly | `PLATFORM_BOOTSTRAP_COMPLETED` |
| Tenant provisioning (B09-B) | Existing exact-target transaction (restricted under enforcement) | `TENANT_CREATED` (after: name, plan, modules, limits, admin user ID; never password/email) |
| Module PATCH / feature flags / access decisions (B09-A) | Existing `withPlatformModuleTransaction` client | `TENANT_MODULE_CHANGED`, `TENANT_FEATURE_FLAGS_CHANGED`, `MODULE_ACCESS_DECIDED` (keeps `TenantModuleAuditLog`) |
| Emergency (B09-D) | Global record: wrap the `ModuleEmergency` insert/close and its audit in one short owner transaction. Per tenant: the existing target transaction. Summary: standalone after the loop | `MODULE_EMERGENCY_STARTED`, `MODULE_EMERGENCY_TENANT_SUSPENDED`/`_RESTORED`, `MODULE_EMERGENCY_LIFTED`, `MODULE_EMERGENCY_COMMAND_COMPLETED` (counts). Dry run writes nothing, as today |
| Tenant suspend/reactivate | Refactor so the `Tenant` status UPDATE and both audits share one transaction (campaign/queue release keeps its current ordering) | `TENANT_SUSPENDED`, `TENANT_REACTIVATED` |
| Impersonation start / exit / review | Session insert or update plus audit in one transaction | `IMPERSONATION_STARTED`, `IMPERSONATION_ENDED`, `IMPERSONATION_REVIEWED` |
| Security policy (tenant and global), networks, platform security settings, usage limits, retention policy, retention run, environment, maintenance banner, module bundles, demo seed/reset | Wrap each write and its audit in a transaction | `SECURITY_POLICY_CHANGED`, `PLATFORM_SECURITY_SETTINGS_CHANGED`, `TENANT_USAGE_LIMITS_CHANGED`, `RETENTION_ENFORCED` (counts), … |
| Marketplace platform actions; platform-scoped privileged-action request/approve/reject | Same transaction where the action has one; else standalone (§6.3) | `MARKETPLACE_APP_SUSPENDED`, `PRIVILEGED_ACTION_REQUESTED`, … |
| `PlatformAdmin` changes | Database trigger (§5.1) | `PLATFORM_ADMIN_MEMBERSHIP_CHANGED` |
| **P1:** platform intent creation, `systemEmailRoute`/canary changes, unknown-acceptance resolution | The intent's platform transaction; settings PATCH transaction | `PLATFORM_INTENT_CREATED`, `SYSTEM_EMAIL_ROUTE_CHANGED`, `UNKNOWN_ACCEPTANCE_RESOLVED` |

The service never calls the writer. When CRM handles a signed service operation that changes platform state (for example a P1 projection adding a platform suppression), CRM writes the row with actor `SYSTEM` and the CRM job name.

### 5.3 Read API and UI (minimal)

- `GET /api/platform-admin/audit` (new route):
  - Guards: `requirePlatformAdmin`, then `requireSavedPlatformAdmin`.
  - Filters: `action`, `actorUserId`, `targetTenantId`, `targetType`+`targetId`, `outcome`, `from`/`to`.
  - Pagination: keyset cursor on `(occurredAt, id)`; `limit` ≤ 100, default 50; no total count, to keep queries bounded.
  - Reads with a fixed system query, because this is a platform table.
  - Response adds actor name/email and target tenant name by join. Snapshots are already redacted.
  - Tenant users get 403. There is no tenant route.
- Repoint the existing `/platform-admin/audit-logs` page (today always empty, §2.4) to this endpoint, using the existing table/filter/dialog components. Before/after is shown as a field diff computed on the client.
- Tenant `/api/audit-logs` is unchanged.
- Viewing is not itself audited (routine choice). Export is owner question 3.

### 5.4 Retention

- The platform audit is never touched by tenant retention (`retention-postgres.ts` only purges `AuditLog`/tenant tables by `tenantId`).
- v1 has **no automatic deletion** (owner question 1). If the owner sets a period, a later operator CLI using the admin credential runs a reviewed purge. That purge:
  - sets a transaction-local marker that the trigger honours only for the table owner and only for rows older than the cut-off;
  - writes its own `PLATFORM_AUDIT_PURGED` row (cut-off, count).

  The marker is a guard against accidents, not a security boundary.
- Off-host encrypted backups (group 6 / phase B B1) carry the table automatically.

### 5.5 Test plan

Add a new default check, `scripts/lib/platform-audit-check.ts`, called from [communications-p0-isolation-check.ts](../../scripts/communications-p0-isolation-check.ts) after the B09-D check. It follows the same conventions:
- generated database/role prefix refusal;
- fixture-only grants;
- both `ENFORCE_TENANT_RLS=false` and `true`;
- `DATABASE_POOL_MAX=2`;
- no provider or network.

Extend the existing B08/B09 checks rather than duplicating their fixtures.

**Positive (both modes)**
- Real handler or CLI calls for each adopted caller write exactly one row with the expected actor type/user, action, target, tenant, reason, outcome and channel:
  - B08 reset, expired and self-service changes for a null-tenant user;
  - bootstrap;
  - provisioning;
  - module PATCH, feature flags and access decision;
  - emergency suspend, lift and summary;
  - suspend/reactivate by a **null-tenant** platform admin (the case today's smoke misses);
  - impersonation start, exit and review;
  - networks/security policy/platform settings/limits/retention;
  - marketplace platform action.
- Tenant-target rows from restricted clients carry `dbRole` = the runtime role. Global rows carry the owner role.
- `occurredAt` ignores a supplied value.
- Snapshots: seed password hash, reset token, MFA secret, API secret and an unknown extra field into before/after inputs. Assert none survive and the allowlisted fields do.
- The tenant `AuditLog` copy for suspend/impersonation is now written with the correct platform actor (`isPlatformAdmin`).
- Read route: keyset pages are stable while concurrent inserts happen, and filters work.

**Negative**
- The restricted runtime role:
  - cannot SELECT the table;
  - cannot INSERT with a foreign or blank `app.tenant_id`, a null `targetTenantId`, or `actorType <> PLATFORM_ADMIN`;
  - cannot UPDATE/DELETE/TRUNCATE.
- The owner fixture role (non-superuser table owner) is blocked by the trigger on UPDATE/DELETE/TRUNCATE. This holds under `session_replication_role = replica` (proves `ENABLE ALWAYS`).
- Writer rejects:
  - forged actors (unknown, ordinary tenant user, revoked membership, inactive or deleted user, `isPlatformAdmin` flag alone);
  - an unknown action;
  - a missing reason where required;
  - an oversize snapshot;
  - a tenant-client write for a global action.
- A tenant admin calling `GET /api/platform-admin/audit` gets 403. `listAuditLogsForTenant` never returns platform rows.
- `comm_service`-shaped role: extend [comm-service-role-check.ts](../../scripts/lib/comm-service-role-check.ts) to prove no access at all.
- Firing the triggers works with EXECUTE revoked from PUBLIC, and the B06 runtime guard still accepts the restricted role.

**Fault (fingerprint compare, both modes)**
- A fixture trigger raising on `PlatformAuditLog` INSERT rolls back the whole business change for every transactional caller (B08, bootstrap, provisioning, module PATCH, emergency per-tenant, suspend, impersonation start, settings writes).
- A business failure after the audit insert leaves no audit row.
- The standalone-exception callers (§6.3) behave as documented: a sign-in still succeeds when its audit fails, and an error is logged.

**Concurrency and pools**
- Two platform actions on different tenants commit concurrently with no audit lock wait.
- Membership is revoked while an operation waits on the module lock: the operation is denied and leaves no SUCCEEDED row.
- In legacy mode, with both owner connections held behind a barrier, the audited operation still completes on the held client (no third checkout).
- The `PlatformAdmin` trigger records direct SQL insert/deactivate/delete as `DATABASE` rows, and bootstrap as `BOOTSTRAP`.

**Unit**
- Registry/redactor tables, route handler validation and the action-code format.

**Existing smoke**
- Add a null-tenant platform-admin case to `tenant-suspend-audit-smoke.ts` when that caller is converted.

### 5.6 Rollout and compatibility

1. **Additive migration:**
   - the table, indexes, check constraints, the three trigger functions and their triggers (`ENABLE ALWAYS`);
   - the `PlatformAdmin` trigger;
   - RLS and the INSERT policy;
   - revoke EXECUTE from PUBLIC on the new functions.

   Use `lock_timeout`/`statement_timeout` like 0165–0167. Adding a trigger to `PlatformAdmin` takes a brief lock on a tiny table.
2. **Migration runner change** (same slice): after `grantAppRolePrivileges`, revoke UPDATE, DELETE and TRUNCATE on `PlatformAuditLog` from the app role. Without this, the blanket grant re-adds them on every run ([db-migrate-local.js:65-67](../../scripts/db-migrate-local.js)). The trigger still blocks in the meantime.
3. **Code** ships after the migration. An old image ignores the table, so rolling back the image is harmless. A new image against a database without the table would fail platform actions, so the release sequence keeps migration-before-image, as spec §19 already requires.
4. **No backfill.** Platform history starts at deployment. Existing tenant `AuditLog` rows stay where they are, and the page explains this.
5. **Production** follows the normal gates: group 3 artifact, group 6 backup before the migration. Until the `crm_app` hardening release, a superuser can still drop or disable the trigger. That residual risk is recorded, and the hardening grant list must include this table (`crm_app`: INSERT/SELECT; restricted role: INSERT).

## 6. Composition details

### 6.1 Which client writes which row

| Execution | Client | How the INSERT is permitted |
|---|---|---|
| Legacy (RLS off), any caller | Owner pool (`crm_app`, superuser today) | Owner bypasses RLS. The trigger still enforces append-only and stamps |
| Restricted, tenant-target platform action (B09-A/B/D per tenant, suspend, limits, impersonation) | Restricted runtime client with `app.tenant_id` = target | INSERT grant plus RLS policy (own target, `PLATFORM_ADMIN` only) |
| Restricted, global or null-tenant action (B08 platform branch, bootstrap, global settings, emergency global record, membership) | Existing private fixed-purpose owner client with cleared tenant settings | Owner. These paths already exist and are fixed-purpose; no new generic owner callback is added |
| `comm_service` | — | No access |

### 6.2 Why not a SECURITY DEFINER writer

A definer function could verify membership in SQL and give the restricted role no table grant at all. It is rejected for v1:
- a callable public-schema definer trips the B06 guard by design;
- one placed in another schema would only move the risk.

The writer's saved-membership recheck plus the `dbRole` stamp gives equivalent attribution evidence without a privileged routine.

### 6.3 Documented exceptions to "same transaction"

1. **Sign-in success/failure, MFA verify events and suspicious-IP notices** for null-tenant users. These paths have no surrounding transaction today ([mfa.ts](../../src/lib/server/mfa.ts) issues separate statements). They use the standalone writer. An audit failure is logged and does **not** lock platform admins out (the same posture as tenant MFA audits today). Making `mfa.ts` transactional is separate work.
2. **Emergency commands.** Global records and per-tenant work are deliberately separate transactions (B09-D). Each part's audit joins its own part, and the summary row is written after the loop.
3. **Denials** (`outcome = DENIED`). The action's transaction has rolled back, so the denial row is written standalone afterwards.
4. **P1 SMTP-route sends** are post-commit. The audited event is the intent creation, not the send.

### 6.4 Tenant-visible copies

Tenant-target platform actions that the code already copies into the tenant's own `AuditLog` (suspend/reactivate, impersonation, marketplace decisions, sign-in networks) keep that copy, now attributed correctly (pass `isPlatformAdmin`, which `writeAuditRow` verifies against saved membership) and linked by `metadata.platformAuditId`. Tenants see only rows for their own tenant, never `PlatformAuditLog`. The content of the tenant copy is unchanged from today.

## 7. Decisions for the owner (ask one at a time; recommended option first)

1. **How long should the platform audit trail be kept?**
   - (a) **Recommended:** keep everything; build no automatic deletion now, and revisit later (the rows are small and few).
   - (b) Keep 3 years, then delete with a reviewed operator tool.
   - (c) Keep 1 year.
   - **Owner answer (2026-12-13): (a)** Keep everything; no automatic deletion for now.

   Context: India's CERT-In directions expect security logs to be kept for at least 180 days. This is not legal advice.
2. **Should the audit trail be made tamper-evident with a hash chain now?**
   - (a) **Recommended:** not now. Rely on database-enforced append-only, the inserting-role stamp and off-site encrypted backups; reconsider together with the `crm_app` hardening release.
   - (b) Add a hash chain now. Every platform action then waits its turn to write, and a superuser could still rewrite the chain.
   - (c) A hash chain plus a daily digest copied off-site to locked storage. Strongest, and the most work.
   - **Owner answer (2026-12-13): (a)** No hash chain in v1. Rely on the trigger, the inserting-role stamp and the locked off-site backups; revisit with the `crm_app` hardening release.
3. **Should platform admins be able to export the platform audit trail?**
   - (a) **Recommended:** no export in the first version; view and filter on screen only. A copy can come from the encrypted backups if ever needed.
   - (b) CSV export for platform admins, each export requiring a reason and itself recorded in the audit trail.
   - **Owner answer (2026-12-13): (a)** View and filter only in v1; no export.

> **All three B21 decisions answered (2026-12-13): no hash chain, keep everything, view only.** Approved for local implementation in P0.

Routine choices I will make without asking (listed so they can be objected to):
- every active platform admin can read the trail (no finer platform roles are enforced today);
- viewing is not audited;
- sign-in audit failure does not block sign-in, while a failure on a privileged change rolls the change back;
- action codes stay uppercase like the existing `AuditLog`;
- tenant copies keep their current content.

## 8. Effort and dependencies

| Piece | Estimate |
|---|---|
| Migration (table, triggers, RLS, membership trigger) and migration-runner revoke | 0.5 day |
| Writer, registry, redactor, unit tests | 1 day |
| Adopt callers (§5.2 P0 rows; transaction refactors for suspend, impersonation, settings writes; fix the dropped/broken tenant copies) | 2.5–3 days |
| Read route and repoint existing page | 1 day |
| Native PG16 check (positive/negative/fault/concurrency, both modes), comm_service extension, smoke update | 2 days |
| Evidence and records (handoff, progress, matrix, traceability, B08/B09 limits) | 0.5 day |
| **Total** | **about 7.5–8 engineering days** |

Owner question 2(b)/(c) would add about 1.5–3 days. Question 3(b) would add about 1 day.

**Dependencies:**
- Owner approval of this design. Questions 1 and 3 do not block the first slice; question 2 affects the schema, so ask it first.
- No external, provider or operator input is needed for local implementation.
- Production application waits for group 3 (release artifact) and group 6 (backup before migration).
- The `crm_app` hardening release must carry this table's grants.

**Unblocks:** the remaining P0 group 1 platform-audit item; the B08/B09 recorded limits; and P1 entry criterion E1-G1 / WP-10 (P1-4.2 reset audit for platform users, P1-4.7 audited Super Admin controls).

**Records not updated by this slice:** per its instructions, this design changed no existing document. When the owner approves, the next slice updates the [handoff](AGENT_HANDOFF.md), [PROGRESS](PROGRESS.md), [matrix](SYSTEM_CALLER_PERMISSION_MATRIX.md), [traceability](TRACEABILITY.md) and the B08/B09 "limits" sections to point here.
