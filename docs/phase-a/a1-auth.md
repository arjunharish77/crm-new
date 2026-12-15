# Phase A — Section A1: Authentication, permissions and secrets

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


## Section summary

| Task | What | Fixes | Effort |
|---|---|---|---|
| A1-1 | Migration 0150: keep today's real admins admin before "All records" stops meaning admin | SEC-1, ADM-1 | S |
| A1-2 | "Workspace admin" = Admin & Settings: Full only (server, SQL copies, role dialog text) | SEC-1, ADM-1 | M |
| A1-3 | SCIM keys can't change an admin's email/role or hand out admin roles | SEC-9 | S–M |
| A1-4 | TOTP codes can't be replayed; backup codes can't be used twice in parallel (migration 0151) | SEC-18 | S |
| A1-5 | MFA enrolment needs the current password and can't overwrite an active factor; other sessions end; email notice | SEC-8 | S–M |
| A1-6 | Platform admins must have two-factor on before any platform-admin action | SEC-12 | S |
| A1-7 | Hide the security-policy switches that do nothing (audit logging, login notifications, failed-login logging, old `enableTwoFactor`); the IP fields leave the generic patch and become real in A1-16 (amended after owner decision 7) | ADM-6 | S |
| A1-8 | Secret-at-rest helpers that read legacy plain text and wrap JSON secrets | SEC-10 (groundwork) | S |
| A1-9 | Encrypt API key secrets (encrypt, not hash: HMAC signed mode needs the raw secret) | SEC-10 | S |
| A1-10 | Encrypt communication-provider and external-integration `secretConfig` | SEC-10 | S–M |
| A1-11 | Encrypt the inbound-webhook signing secrets | SEC-10 | S |
| A1-12 | Encrypt TOTP seeds (`User.mfaSecret`) | SEC-18 | S |
| A1-13 | One-off backfill that encrypts every existing plain-text secret + real-DB smoke | SEC-10, SEC-18 | S–M |
| A1-14 | One registry for browser in-memory caches (views metadata, contextual forms, report annotations, personalization): keyed by workspace+person, cleared on sign-out/sign-in/impersonation | FE-1 | M |
| A1-15 | Lead statuses store: scoped to the signed-in identity, error surfaced and retried | FE-22, FE-1 | S |
| A1-16 | Workspace sign-in IP allowlist (owner decision 7): IPv4/IPv6 CIDR approved and blocked lists checked at sign-in and on every signed-in request; validated save that can't lock out the saving admin; platform admins and impersonation exempt; throttled audit; 60 s policy cache; Settings page + platform recovery card; migration 0152 resets the old dead switch; real-DB smoke | SEC-12, ADM-6 | M (2–3 days) |

**Total effort:** about 8–11 developer-days (6–8 for A1-1..A1-15, plus 2–3 for A1-16 after owner decision 7).
**Migrations used:** `0150_tenant_admin_from_admin_module.sql` (A1-1), `0151_mfa_totp_replay_guard.sql` (A1-4), `0152_ip_allowlist_reset.sql` (A1-16, data only: switches the never-enforced "Enforce IP Restrictions" off so enforcement can't start by surprise at deploy). No other schema changes; the secret encryption needs no new columns (ciphertext goes in the existing text/jsonb columns), and the allowlist uses the existing `SecurityPolicy` IP columns.

**Findings verified against current code (2026-12-03):** every finding in this section is still open as described. Two corrections to the audit:
- SEC-1's list of SQL copies is right (`module-emergency.ts:89`, `module-entitlements.ts:224`, `module-health.ts:336`, `usage-limits.ts:220`, plus `scripts/api-regression-smoke.js:75`). The TS copies in `crm.ts:1226` (dashboard persona preset) and `inbuilt-reports.ts:66` (ROI reports) are **data-visibility** decisions, not admin powers: an "All records" head of admissions seeing the ROI reports or the "admin" dashboard preset is fine. They are left as they are; only their variable names/comments change (A1-2).
- FE-1 listed three caches; two more module-level caches hold workspace data and are included in A1-14: `src/components/dashboard/widget-library.tsx:154` (`sharedAnnotations`, report annotations) and `src/lib/personalization-cache.ts:13` (`latest` + an unscoped localStorage key `unnatify.personalization`). `src/lib/date-format.ts:48` holds only display settings and is refreshed at sign-in, so it is left alone.
- SEC-10 missed one plain-text secret of the same kind: the telephony webhook secret and click-to-call headers in `IntegrationSetting(type='TELEPHONY').config` (`telephony-webhook.ts:85-103,136-146`; the settings screen reads them straight from `config`). Not planned here (out of the audit's list, many readers); listed under Risks as a follow-up.

**Deploy order inside this section:** A1-1 then A1-2 must ship in the same deploy (A1-1 alone changes nothing visible; A1-2 alone could demote admins). A1-8 → A1-9/10/11/12 → A1-13 (the backfill script runs once after the deploy that contains A1-9..A1-12). A1-4 → A1-5 → A1-12 (all edit `mfa.ts` and its test mocks, in that order). A1-14 before A1-15 (the lead-status store uses the registry). A1-6 → A1-7 → A1-16 (A1-16 edits the end of `resolveUserFromPayload` after A1-6, adds a mock line to A1-6's test, and puts its card where A1-7 removed "Audit & Compliance"); A1-16 ships in deploy 1 with the rest of A1.

---
### Task A1-1: Migration 0150 — keep today's real admins admin  (fixes: SEC-1, ADM-1)
**Why:** Today any role with "All records" is a workspace admin (`auth-admin-postgres.ts:345`). A1-2 makes only "Admin & Settings: Full" an admin. Before that ships, roles that were admins *only* through "All records" and never had the Admin module set at all (seeded/scripted roles from before the module setting existed) must be given `modules.admin = "full"` so nobody who really is an admin loses Settings, and no workspace is left without any admin.
**Files:**
- Create `migrations/0150_tenant_admin_from_admin_module.sql`
- Create `scripts/tenant-admin-roles-smoke.ts`
- Read for context: `src/lib/repositories/auth-admin-postgres.ts:340-346` (current rule), `:695-705` (new-tenant "Tenant Admin" seed already has `admin: "full"`), `src/app/dashboard/settings/access/roles/role-dialog.tsx:63` (`NEW_ROLE_NONE` includes `admin`: every role created in the UI stores an explicit `admin` level), `scripts/seed-demo-test-data.js:228-235` ("Finance & Payout Admin" = All records + `admin: "none"`, the exact case that must stop being admin), `scripts/db-migrate-local.js:86-95` (runner wraps each file in a transaction: no `begin/commit` in the file).

**Rule the migration applies (the default; see Decision 1):**
1. A tenant role with `recordAccess = "ALL"`, not a partner role, whose `modules.admin` is **not set at all** → set `modules.admin = "full"` (it was created before the setting existed, and its owner never chose "not admin").
2. A role with "All records" whose `modules.admin` is explicitly `none`/`read`/`write` is **not** promoted: whoever built it in the role dialog chose "not an admin" — that is the privilege escalation SEC-1 closes.
3. Lock-out guard: any workspace that, after step 1, has no active user on an `admin = "full"` role gets `admin = "full"` on its "All records" roles that have active users. (Better a too-wide admin than a workspace nobody can administer; Decision 1 lists them for review.)
4. `RAISE NOTICE` prints the three counts so the deploy log shows what happened.

**What existing workspaces notice:** roles built in the role dialog with "All records" and Admin & Settings left at "No access/Read/Write" lose Settings, user/role admin, API keys, integrations, privacy erasure and the module-restriction bypass at the next request (A1-2). Their record visibility does not change. Everyone on the seeded "Tenant Admin" role is unaffected.

**Interfaces:** Consumes: nothing. Produces: data change only (`Role.permissions.modules.admin`).

- [ ] Step 1: Write the failing smoke — `scripts/tenant-admin-roles-smoke.ts`:
```ts
/**
 * Local-only real-database check for migration 0150 (phase A, A1-1 / SEC-1):
 *   - an "All records" role whose Admin module was never set becomes an explicit admin;
 *   - an "All records" role whose Admin module was set to anything but Full is left alone;
 *   - a workspace that would otherwise have no admin keeps one;
 *   - partner roles and Own/Team roles are never touched;
 *   - running it twice changes nothing more.
 * Everything (temporary tenants included) runs inside one transaction that is rolled back,
 * so the migration's whole-database scan leaves the developer's database exactly as it was.
 * Run: npx tsx scripts/tenant-admin-roles-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const migration = readFileSync(new URL("../migrations/0150_tenant_admin_from_admin_module.sql", import.meta.url), "utf8");
  const client = await getPool().connect();
  const q = (sql: string, args: unknown[] = []) => client.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  try {
    await q("begin");
    const tenantA = randomUUID();
    const tenantB = randomUUID();
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Admin roles smoke A', now()), ($2, 'Admin roles smoke B', now())`, [tenantA, tenantB]);
    const role = async (tenantId: string, name: string, permissions: object) => {
      const id = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, name, permissions]);
      return id;
    };
    const person = async (tenantId: string, roleId: string, status = "ACTIVE") => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, $5, now())`, [id, tenantId, `admin-roles.${id.slice(0, 8)}@smoke.invalid`, roleId, status]);
      return id;
    };
    // Tenant A has a real admin; tenant B's only active user is on an All-records role explicitly set to "not admin".
    const aAdmin = await role(tenantA, "Tenant Admin", { recordAccess: "ALL", modules: { admin: "full" } });
    const aUnset = await role(tenantA, "Head of admissions", { recordAccess: "ALL", modules: { leads: "write" } });
    const aNoModules = await role(tenantA, "Old seeded admin", { recordAccess: "ALL" });
    const aExplicitNone = await role(tenantA, "Finance & Payout Admin", { recordAccess: "ALL", modules: { admin: "none" } });
    const aPartner = await role(tenantA, "Partner", { recordAccess: "ALL", isPartnerRole: true });
    const aOwn = await role(tenantA, "Counsellor", { recordAccess: "OWN" });
    await person(tenantA, aAdmin);
    await person(tenantA, aExplicitNone);
    const bManager = await role(tenantB, "Manager", { recordAccess: "ALL", modules: { admin: "write" } });
    const bUnused = await role(tenantB, "Unused all-records", { recordAccess: "ALL", modules: { admin: "none" } });
    await person(tenantB, bManager);

    const adminLevel = async (roleId: string) => (await q(`select permissions #>> '{modules,admin}' as level from "Role" where id = $1`, [roleId])).rows[0]?.level ?? null;
    const permissionsOf = async (roleId: string) => (await q(`select permissions from "Role" where id = $1`, [roleId])).rows[0]?.permissions;

    const leadsBefore = (await permissionsOf(aUnset)).modules.leads;
    await q(migration);

    check((await adminLevel(aUnset)) === "full", "an All-records role whose Admin module was never set becomes an explicit admin");
    check((await permissionsOf(aUnset)).modules.leads === leadsBefore, "its other module levels are kept");
    check((await adminLevel(aNoModules)) === "full", "an All-records role with no modules object at all becomes an explicit admin");
    check((await adminLevel(aExplicitNone)) === "none", "an All-records role explicitly set to no admin access is left alone");
    check((await adminLevel(aPartner)) === null, "a partner role is never promoted");
    check((await adminLevel(aOwn)) === null, "an Own-records role is never promoted");
    check((await adminLevel(bManager)) === "full", "a workspace that would have no admin keeps one: its active All-records role becomes admin");
    check((await adminLevel(bUnused)) === "none", "the lock-out guard only promotes roles somebody active is on");

    const snapshot = async () => JSON.stringify((await q(`select id, permissions from "Role" where "tenantId" in ($1, $2) order by id`, [tenantA, tenantB])).rows);
    const before = await snapshot();
    await q(migration);
    check((await snapshot()) === before, "running it again changes nothing");

    console.log(`tenant-admin-roles-smoke: ${checks} checks passed`);
  } finally {
    await q("rollback").catch(() => undefined);
    client.release();
    await getPool().end().catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```
- [ ] Step 2: Run it: `npx tsx scripts/tenant-admin-roles-smoke.ts`. Expected failure: `ENOENT: no such file or directory, open '.../migrations/0150_tenant_admin_from_admin_module.sql'`.
- [ ] Step 3: Implementation — create `migrations/0150_tenant_admin_from_admin_module.sql`:
```sql
-- Phase A, A1-1 (SEC-1 / ADM-1): "All records" stops meaning "workspace admin" in A1-2; only
-- Role.permissions.modules.admin = 'full' will. Before that ships:
--   1. All-records roles that never set the Admin module (seeded or scripted before the setting
--      existed) become explicit admins, so nobody who really is an admin loses Settings.
--   2. All-records roles whose Admin module was set to none/read/write are NOT promoted: the
--      person who built them chose "not an admin". That is exactly the escalation SEC-1 closes.
--   3. Lock-out guard: a workspace left with no active admin keeps its active All-records roles
--      as admins.
-- Partner roles are never touched. Idempotent: a second run finds nothing to change.
do $$
declare
  promoted_unset integer := 0;
  promoted_lockout integer := 0;
  no_longer_admin integer := 0;
begin
  update "Role" r
     set permissions = jsonb_set(r.permissions, '{modules}', coalesce(r.permissions -> 'modules', '{}'::jsonb) || '{"admin": "full"}'::jsonb, true),
         "updatedAt" = now()
   where r."tenantId" is not null
     and r.permissions ->> 'recordAccess' = 'ALL'
     and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
     and coalesce(jsonb_typeof(r.permissions -> 'modules'), 'object') = 'object'
     and nullif(r.permissions #>> '{modules,admin}', '') is null;
  get diagnostics promoted_unset = row_count;

  update "Role" r
     set permissions = jsonb_set(r.permissions, '{modules}', coalesce(r.permissions -> 'modules', '{}'::jsonb) || '{"admin": "full"}'::jsonb, true),
         "updatedAt" = now()
   where r."tenantId" is not null
     and r.permissions ->> 'recordAccess' = 'ALL'
     and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
     and coalesce(jsonb_typeof(r.permissions -> 'modules'), 'object') = 'object'
     and coalesce(r.permissions #>> '{modules,admin}', '') <> 'full'
     and exists (
       select 1 from "User" u
        where u."roleId" = r.id and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
     )
     and not exists (
       select 1 from "User" u
         join "Role" ar on ar.id = u."roleId"
        where u."tenantId" = r."tenantId" and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'
          and ar.permissions #>> '{modules,admin}' = 'full'
          and coalesce(ar.permissions ->> 'isPartnerRole', 'false') <> 'true'
     );
  get diagnostics promoted_lockout = row_count;

  select count(*) into no_longer_admin
    from "Role" r
   where r."tenantId" is not null
     and r.permissions ->> 'recordAccess' = 'ALL'
     and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
     and coalesce(r.permissions #>> '{modules,admin}', '') <> 'full';

  raise notice '0150: % role(s) made explicit admins (Admin module was unset); % role(s) kept admin so a workspace is not left without one; % All-records role(s) are no longer admins',
    promoted_unset, promoted_lockout, no_longer_admin;
end $$;
```
  Note for the executor: the lock-out `update` evaluates its `not exists` against the table as it was at statement start, so in a workspace with two qualifying roles both are promoted. That is intended (we can't tell which one the customer considers "the admin").
- [ ] Step 4: Run `npx tsx scripts/tenant-admin-roles-smoke.ts`. Expected: `tenant-admin-roles-smoke: 9 checks passed`.
- [ ] Step 5: Verify:
  - Before applying on any shared database, list what will change (read-only):
    ```sql
    select t.name as workspace, r.name as role, r.permissions #>> '{modules,admin}' as admin_level,
           (select count(*) from "User" u where u."roleId" = r.id and u."deletedAt" is null and coalesce(u.status,'ACTIVE') = 'ACTIVE') as active_users
      from "Role" r join "Tenant" t on t.id = r."tenantId"
     where r.permissions ->> 'recordAccess' = 'ALL' and coalesce(r.permissions ->> 'isPartnerRole','false') <> 'true'
       and coalesce(r.permissions #>> '{modules,admin}','') <> 'full'
     order by 1, 2;
    ```
    Rows with `admin_level` empty will become admins; rows with `none/read/write` will stop being admins once A1-2 ships (unless the lock-out guard applies). Send that list to the owner (Decision 1).
  - `npm run db:migrate:local` → `Applied 0150_tenant_admin_from_admin_module.sql` and a `NOTICE: 0150: …` line. Run it again → `Skipped 0150_tenant_admin_from_admin_module.sql`.
  - `npx vitest run tests/migration-upgrade.test.ts` → all pass.

---

### Task A1-2: "Workspace admin" means Admin & Settings: Full — nothing else  (fixes: SEC-1, ADM-1)

> **Coordinator note:** A5-1 (admin-only exports), A3-11 (who may add webhook steps) and A6-1 (settings need admin) all rely on this new meaning of "workspace admin". Ship A1-1 and A1-2 in the first deploy of phase A.
**Why:** "All records" is a visibility setting, but `getCurrentUserById` turns it into full workspace admin (create admins, API keys, integrations, privacy erasure, bypass every module restriction). One shared rule — `modules.admin === "full"` on a non-partner role — is used by the request user, the role guard (which reads `user.isTenantAdmin`) and the four SQL copies that pick "admins to notify".
**Files:**
- Create `src/lib/tenant-admin.ts`
- Modify `src/lib/repositories/auth-admin-postgres.ts:1-8` (import) and `:345` (the rule)
- Modify the SQL copies: `src/lib/server/module-emergency.ts:85-93`, `src/lib/server/module-entitlements.ts:219-227`, `src/lib/server/module-health.ts:329-338`, `src/lib/server/usage-limits.ts:214-223`
- Modify `src/lib/server/inbuilt-reports.ts:62-68` (keep behaviour, make the rule explicit)
- Modify comments only: `src/lib/server/auth.ts:288-291`, `src/components/auth/role-guard.tsx:22-25`, `src/app/api/roles/route.ts:6-8`
- Modify `src/app/dashboard/settings/access/roles/role-dialog.tsx:87-91` (wording)
- Modify `scripts/api-regression-smoke.js:70-76` (how it picks "a tenant admin")
- Test: create `tests/tenant-admin.test.ts`
- Left unchanged on purpose: `src/lib/server/crm.ts:1221-1229` (dashboard *preset* choice by visibility, not a permission).

**Interfaces:**
- Produces `isTenantAdminPermissions(permissions: unknown): boolean` and `TENANT_ADMIN_ROLE_SQL: string` (SQL predicate over a `"Role"` aliased `r`) from `@/lib/tenant-admin` (no server imports, safe for client code).
- Consumes: `getCurrentUserById` (unchanged signature; `isTenantAdmin` now follows the new rule).

- [ ] Step 1: Write the failing test — `tests/tenant-admin.test.ts`:
```ts
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-2 (SEC-1 / ADM-1): "All records" is about which records someone sees. Only the
// Admin & Settings module at "full" makes a role a workspace admin.
const db = vi.hoisted(() => {
  const state: { role: any } = { role: null };
  const queryOneAsSystem = vi.fn(async (sql: string) => {
    if (sql.includes('from "User" where id')) {
      return { id: "user-1", email: "a@example.invalid", name: "A", tenantId: "tenant-1", roleId: "role-1", mfaEnabled: false, status: "ACTIVE", deletedAt: null };
    }
    if (sql.includes('from "Role" where id')) return state.role;
    if (sql.includes('from "Tenant" where id')) return { status: "ACTIVE", environment: "PRODUCTION", name: "Tenant" };
    return null;
  });
  return {
    state,
    queryOneAsSystem,
    queryAsSystem: vi.fn(async () => []),
    executeAsSystem: vi.fn(),
    query: vi.fn(async () => []),
    queryOne: vi.fn(async () => null),
    execute: vi.fn(),
  };
});
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/usage-limits", () => ({ assertSeatAvailable: vi.fn(), lockTenantSeats: vi.fn() }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ seedDefaultLeadStatuses: vi.fn() }));

import { isTenantAdminPermissions, TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";

describe("isTenantAdminPermissions", () => {
  it("All records alone is not admin", () => {
    expect(isTenantAdminPermissions({ recordAccess: "ALL" })).toBe(false);
    expect(isTenantAdminPermissions({ recordAccess: "ALL", modules: { admin: "write" } })).toBe(false);
  });
  it("Admin & Settings at Full is admin, whatever the record access", () => {
    expect(isTenantAdminPermissions({ recordAccess: "OWN", modules: { admin: "full" } })).toBe(true);
    expect(isTenantAdminPermissions({ recordAccess: "ALL", modules: { admin: "full" } })).toBe(true);
  });
  it("a partner role is never admin", () => {
    expect(isTenantAdminPermissions({ isPartnerRole: true, modules: { admin: "full" } })).toBe(false);
  });
  it("missing or malformed permissions are not admin", () => {
    expect(isTenantAdminPermissions(null)).toBe(false);
    expect(isTenantAdminPermissions("full")).toBe(false);
    expect(isTenantAdminPermissions({ modules: "full" })).toBe(false);
  });
});

describe("getCurrentUserById", () => {
  beforeEach(() => { db.state.role = null; });

  it("a role with All records but no admin module is not a tenant admin", async () => {
    db.state.role = { id: "role-1", name: "Head of admissions", permissionTemplateId: null, permissions: { recordAccess: "ALL", modules: { admin: "none" } } };
    const user = await getCurrentUserById("user-1");
    expect(user?.isTenantAdmin).toBe(false);
  });

  it("a role with Admin & Settings at Full is a tenant admin", async () => {
    db.state.role = { id: "role-1", name: "Tenant Admin", permissionTemplateId: null, permissions: { recordAccess: "ALL", modules: { admin: "full" } } };
    const user = await getCurrentUserById("user-1");
    expect(user?.isTenantAdmin).toBe(true);
  });
});

describe("SQL copies of the admin rule", () => {
  const files = [
    "src/lib/server/module-emergency.ts",
    "src/lib/server/module-entitlements.ts",
    "src/lib/server/module-health.ts",
    "src/lib/server/usage-limits.ts",
  ];
  it.each(files)("%s picks admins with the shared predicate, never by All records", (file) => {
    const source = readFileSync(file, "utf8");
    expect(source).not.toContain("->> 'recordAccess' = 'ALL'");
    expect(source).toContain("TENANT_ADMIN_ROLE_SQL");
  });
  it("the shared predicate checks only the admin module and excludes partners", () => {
    expect(TENANT_ADMIN_ROLE_SQL).toContain("'admin' = 'full'");
    expect(TENANT_ADMIN_ROLE_SQL).toContain("isPartnerRole");
    expect(TENANT_ADMIN_ROLE_SQL).not.toContain("recordAccess");
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/tenant-admin.test.ts`. Expected failure: `Failed to resolve import "@/lib/tenant-admin"`.
- [ ] Step 3: Implementation.
  1. Create `src/lib/tenant-admin.ts`:
```ts
// Who is a workspace administrator (phase A, A1-2; SEC-1 / ADM-1). Only a role whose
// "Admin & Settings" module is "full". Record access ("All records") decides which records
// someone sees and never makes them an admin. Partner roles are never admins.
// No server imports: the role guard and other client code may use this too.
export function isTenantAdminPermissions(permissions: unknown): boolean {
  if (!permissions || typeof permissions !== "object") return false;
  const value = permissions as { isPartnerRole?: unknown; modules?: unknown };
  if (value.isPartnerRole === true) return false;
  if (!value.modules || typeof value.modules !== "object") return false;
  return (value.modules as Record<string, unknown>).admin === "full";
}

// The same rule for SQL that joins "User" u to "Role" r (admin notification recipients).
export const TENANT_ADMIN_ROLE_SQL = `(r.permissions -> 'modules' ->> 'admin' = 'full' and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true')`;
```
  2. `src/lib/repositories/auth-admin-postgres.ts` — add `import { isTenantAdminPermissions } from "@/lib/tenant-admin";` after line 8, and replace line 345:
```diff
-    isTenantAdmin: rolePermissions?.recordAccess === "ALL" || rolePermissions?.modules?.admin === "full",
+    // A1-2 (SEC-1): only Admin & Settings at Full makes an admin; "All records" is visibility only.
+    isTenantAdmin: isTenantAdminPermissions(rolePermissions),
```
  3. In each of `module-emergency.ts`, `module-entitlements.ts`, `module-health.ts`, `usage-limits.ts` add `import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";` and replace the one line
```diff
-       and (r.permissions -> 'modules' ->> 'admin' = 'full' or r.permissions ->> 'recordAccess' = 'ALL')`,
+       and ${TENANT_ADMIN_ROLE_SQL}`,
```
  (indentation differs per file; the four queries are already template literals.)
  4. `src/lib/server/inbuilt-reports.ts:62-68`:
```diff
 function assertSensitiveReportAccess(user: TenantUser, reportKey: string) {
   if (!SENSITIVE_REPORT_KEYS.has(reportKey)) return;
   if (user.isPlatformAdmin) return;
   const permissions = user.role && typeof user.role === "object" ? (user.role as any).permissions : null;
-  const isTenantAdmin = permissions?.recordAccess === "ALL" || permissions?.modules?.admin === "full";
-  if (!isTenantAdmin) throw new Error("SENSITIVE_REPORT_ACCESS_DENIED");
+  // ROI reports are leadership data: admins, and anyone who already sees every record. "All
+  // records" no longer makes someone an admin (A1-2 / SEC-1), but these aggregates show them
+  // nothing wider than the records they can already open.
+  const allowed = (user as any).isTenantAdmin === true || isTenantAdminPermissions(permissions) || permissions?.recordAccess === "ALL";
+  if (!allowed) throw new Error("SENSITIVE_REPORT_ACCESS_DENIED");
 }
```
  (add `import { isTenantAdminPermissions } from "@/lib/tenant-admin";`).
  5. Comments: `auth.ts:288-291` → `// Tenant-admin gate. "Admin" is Role.permissions.modules.admin === "full" (see lib/tenant-admin.ts); "All records" is visibility only (A1-2 / SEC-1).` `role-guard.tsx:22-25` → replace "(`isTenantAdmin`: All-records access or full admin module access)" with "(`isTenantAdmin`: the Admin & Settings module at Full; see lib/tenant-admin.ts)". `api/roles/route.ts:6-8` → "which can grant modules.admin:"full", i.e. mint a new admin role".
  6. `role-dialog.tsx:87-91`:
```diff
-    { value: "ALL", label: "All Records", description: "Can see all organization data" },
+    { value: "ALL", label: "All Records", description: "Can see all organization data. This doesn't make them an admin: set Admin & Settings to Full for that." },
```
  7. `scripts/api-regression-smoke.js:75`:
```diff
-           and (r.permissions->>'recordAccess' = 'ALL' or r.permissions->'modules'->>'admin' = 'full')
+           and r.permissions->'modules'->>'admin' = 'full'
```
- [ ] Step 4: Run `npx vitest run tests/tenant-admin.test.ts`. Expected: 11 tests pass.
- [ ] Step 5: Verify:
  - `npx vitest run tests/user-role-admin-authorization.test.ts tests/admin-only-routes.test.ts tests/inbuilt-reports-postgres.test.ts tests/auth.test.ts tests/record-scope.test.ts` → all pass (the ROI tests that use an "All records" user without the admin module still pass because of step 3.4).
  - `/usr/bin/grep -rn "recordAccess.*ALL.*admin\|admin.*full.*recordAccess" src/lib src/app src/components` → only `crm.ts:1226` (persona preset) remains.
  - `npx tsc --noEmit -p .` → no errors. `npm run lint:crm` → no errors.
  - Smokes that create admin users: `npx tsx scripts/audience-batches-smoke.ts`, `npx tsx scripts/module-health-smoke.ts`, `npx tsx scripts/usage-limits-smoke.ts`, `npx tsx scripts/module-emergency-smoke.ts` → each prints `… checks passed` (they already use `modules.admin = "full"`).
  - Manual (local app): sign in as a user whose role is "All records" + Admin & Settings "No access" → `/dashboard/settings` redirects to `/dashboard`; `POST /api/users` returns 403. A "Tenant Admin" user still reaches Settings.

---

### Task A1-3: SCIM keys can't take over or mint administrators  (fixes: SEC-9)
**Why:** An API key with `users: write` can PATCH a tenant admin's `userName` to the attacker's mailbox and then use "Forgot password", or create a user with role "Tenant Admin". Administrator accounts and administrator roles are managed only inside the CRM; SCIM keeps managing everyone else, and an email change on anyone ends their sessions and outstanding reset links.
**Files:**
- Modify `src/lib/server/scim.ts:1-6` (imports), `:164-173` (`resolveScimRoleId`), `:211-232` (`applyScimUserPatch`), `:234-239` (`replaceScimUser`), `:316-333` (`applyGroupDefaults`), `:462-464` (`setDefaultScimRoleId`)
- Modify `src/app/api/admin/scim/default-role/route.ts:17-30` (map the new errors)
- Test: create `tests/scim-admin-protection.test.ts` (separate file: it needs `@/lib/server/sessions` mocked; `tests/scim.test.ts` stays as it is and must keep passing — the admin checks are folded into queries it already mocks, so its `mockResolvedValueOnce` sequences don't shift)

**Behaviour (what IdP admins will notice):**
- Creating a user with an administrator role (by `roles` value or via the workspace's default SCIM role) → `403 mutability` "SCIM can't give anyone an administrator role…".
- Changing an administrator's email → `403 mutability`. Sending the *same* email (any case) is fine (IdPs resend it on every PUT).
- Any role sent for an administrator (PUT always sends one) is ignored; their role stays. Assigning an admin role to a non-admin → 403.
- A Group's default role is not applied to an administrator, and an admin default role is never applied.
- Email change on a non-admin: sessions revoked (`SCIM_EMAIL_CHANGED`), unused password-reset links expired, remembered devices removed.
- Settings › SCIM default role: picking an administrator role → 400 "Pick a role that isn't an administrator role".
- Deactivating/deleting an admin through SCIM still works (normal off-boarding).

**Interfaces:** Consumes `isTenantAdminPermissions` (A1-2), `revokeAllSessionsForUser(userId, reason)` (`sessions.ts:194`). Produces: `setDefaultScimRoleId` now throws `Error("SCIM_DEFAULT_ROLE_NOT_FOUND" | "SCIM_DEFAULT_ROLE_IS_ADMIN")`.

- [ ] Step 1: Write the failing test — `tests/scim-admin-protection.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-3 (SEC-9): a SCIM/users:write API key must not be able to take over or create an
// administrator (email change + "Forgot password", or provisioning someone as Tenant Admin).
const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
const adminMocks = vi.hoisted(() => ({ createTenantScopedUser: vi.fn(), updateTenantScopedUser: vi.fn() }));
const adminModulesMocks = vi.hoisted(() => ({
  createTeamForTenant: vi.fn(), updateTeamForTenant: vi.fn(), deleteTeamForTenant: vi.fn(),
  addTeamMemberForTenant: vi.fn(), removeTeamMemberForTenant: vi.fn(),
}));
const sessionMocks = vi.hoisted(() => ({ revokeAllSessionsForUser: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/admin", () => adminMocks);
vi.mock("@/lib/server/admin-modules", () => adminModulesMocks);
vi.mock("@/lib/server/sessions", () => sessionMocks);

import { createScimUser, patchScimUser, replaceScimUser, createScimGroup, setDefaultScimRoleId } from "@/lib/server/scim";

const ctx = { tenantId: "tenant-a", actorId: "apikey-1" };
const ADMIN = { modules: { admin: "full" }, recordAccess: "ALL" };
const REP = { modules: { admin: "none" }, recordAccess: "OWN" };
const userRow = (overrides: Record<string, unknown> = {}) => ({
  id: "user-1", email: "rep@example.com", name: "Rep", status: "ACTIVE", externalId: null,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", roleName: "Rep", ...overrides,
});

beforeEach(() => {
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(undefined);
  adminMocks.createTenantScopedUser.mockReset();
  adminMocks.updateTenantScopedUser.mockReset().mockResolvedValue(undefined);
  adminModulesMocks.createTeamForTenant.mockReset();
  adminModulesMocks.addTeamMemberForTenant.mockReset().mockResolvedValue(undefined);
  sessionMocks.revokeAllSessionsForUser.mockReset().mockResolvedValue(undefined);
});

describe("provisioning", () => {
  it("refuses to create a user with an administrator role named in `roles`", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "role-admin", permissions: ADMIN });
    await expect(createScimUser(ctx, { userName: "x@example.com", roles: [{ value: "Tenant Admin" }] })).rejects.toMatchObject({ status: 403, scimType: "mutability" });
    expect(adminMocks.createTenantScopedUser).not.toHaveBeenCalled();
  });

  it("refuses when the workspace's default SCIM role is an administrator role", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ defaultScimRoleId: "role-admin", defaultRolePermissions: ADMIN });
    await expect(createScimUser(ctx, { userName: "x@example.com" })).rejects.toMatchObject({ status: 403 });
    expect(adminMocks.createTenantScopedUser).not.toHaveBeenCalled();
  });
});

describe("changing an existing user", () => {
  it("refuses to change an administrator's email", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "admin-1", status: "ACTIVE", email: "boss@example.com", roleId: "role-admin", rolePermissions: ADMIN });
    await expect(patchScimUser(ctx, "admin-1", [{ op: "replace", path: "userName", value: "attacker@evil.example" }])).rejects.toMatchObject({ status: 403 });
    expect(dbMocks.execute).not.toHaveBeenCalledWith(expect.stringContaining("email ="), expect.anything());
  });

  it("accepts the same email for an administrator (IdPs resend it)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "admin-1", status: "ACTIVE", email: "boss@example.com", roleId: "role-admin", rolePermissions: ADMIN })
      .mockResolvedValueOnce(userRow({ id: "admin-1", email: "boss@example.com" }));
    await expect(patchScimUser(ctx, "admin-1", [{ op: "replace", path: "userName", value: "Boss@Example.com" }])).resolves.toBeTruthy();
    expect(sessionMocks.revokeAllSessionsForUser).not.toHaveBeenCalled();
  });

  it("changing a non-admin's email ends their sessions, reset links and remembered devices", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "user-1", status: "ACTIVE", email: "old@example.com", roleId: "role-rep", rolePermissions: REP })
      .mockResolvedValueOnce(userRow({ email: "new@example.com" }));
    await patchScimUser(ctx, "user-1", [{ op: "replace", path: "userName", value: "new@example.com" }]);
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining("email ="), expect.arrayContaining(["new@example.com", "tenant-a", "user-1"]));
    expect(sessionMocks.revokeAllSessionsForUser).toHaveBeenCalledWith("user-1", "SCIM_EMAIL_CHANGED");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"PasswordResetToken"'), ["user-1", "tenant-a"]);
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('delete from "TrustedDevice"'), ["user-1", "tenant-a"]);
  });

  it("ignores a role sent for an administrator on PUT (their role stays)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "role-rep", permissions: REP }) // roles[0] lookup
      .mockResolvedValueOnce({ id: "admin-1", status: "ACTIVE", email: "boss@example.com", roleId: "role-admin", rolePermissions: ADMIN })
      .mockResolvedValueOnce(userRow({ id: "admin-1" }));
    await replaceScimUser(ctx, "admin-1", { userName: "boss@example.com", displayName: "Boss", roles: [{ value: "Rep" }] });
    expect(adminMocks.updateTenantScopedUser).toHaveBeenCalledTimes(1);
    expect(adminMocks.updateTenantScopedUser.mock.calls[0][2].roleId).toBeUndefined();
  });

  it("refuses to give a non-admin an administrator role on PUT", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "role-admin", permissions: ADMIN });
    await expect(replaceScimUser(ctx, "user-1", { userName: "rep@example.com", roles: [{ value: "Tenant Admin" }] })).rejects.toMatchObject({ status: 403 });
    expect(adminMocks.updateTenantScopedUser).not.toHaveBeenCalled();
  });
});

describe("group default roles", () => {
  const team = { id: "team-1", name: "Sales", externalId: null, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };

  it("never applies an administrator default role", async () => {
    adminModulesMocks.createTeamForTenant.mockResolvedValueOnce({ id: "team-1" });
    dbMocks.queryOne
      .mockResolvedValueOnce({ defaultRoleId: "role-admin", defaultSalesGroupId: null, defaultRolePermissions: ADMIN, memberRolePermissions: REP })
      .mockResolvedValueOnce(team);
    await createScimGroup(ctx, { displayName: "Sales", members: [{ value: "user-1" }] });
    expect(adminMocks.updateTenantScopedUser).not.toHaveBeenCalled();
  });

  it("never changes an administrator's role through a group", async () => {
    adminModulesMocks.createTeamForTenant.mockResolvedValueOnce({ id: "team-1" });
    dbMocks.queryOne
      .mockResolvedValueOnce({ defaultRoleId: "role-rep", defaultSalesGroupId: null, defaultRolePermissions: REP, memberRolePermissions: ADMIN })
      .mockResolvedValueOnce(team);
    await createScimGroup(ctx, { displayName: "Sales", members: [{ value: "admin-1" }] });
    expect(adminMocks.updateTenantScopedUser).not.toHaveBeenCalled();
  });
});

describe("setDefaultScimRoleId", () => {
  it("refuses an administrator role", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ permissions: ADMIN });
    await expect(setDefaultScimRoleId("tenant-a", "role-admin")).rejects.toThrow("SCIM_DEFAULT_ROLE_IS_ADMIN");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("refuses a role from another workspace", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(setDefaultScimRoleId("tenant-a", "role-elsewhere")).rejects.toThrow("SCIM_DEFAULT_ROLE_NOT_FOUND");
  });

  it("clearing it needs no lookup", async () => {
    await setDefaultScimRoleId("tenant-a", null);
    expect(dbMocks.queryOne).not.toHaveBeenCalled();
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"defaultScimRoleId"'), expect.arrayContaining([null, "tenant-a"]));
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/scim-admin-protection.test.ts`. Expected: most cases fail (e.g. `promise resolved "{…}" instead of rejecting` for the admin-role cases; `SCIM_DEFAULT_ROLE_IS_ADMIN` not thrown).
- [ ] Step 3: Implementation in `src/lib/server/scim.ts`.
  1. Imports: add `import { isTenantAdminPermissions } from "@/lib/tenant-admin";`.
  2. Replace `resolveScimRoleId` (lines 164-173):
```ts
// A1-3 (SEC-9): administrator roles are handed out only inside the CRM, never by an IdP key.
function assertScimAssignableRole(permissions: unknown) {
  if (isTenantAdminPermissions(permissions)) {
    throw new ScimError(403, "SCIM can't give anyone an administrator role. An admin can do that in Settings › Users.", "mutability");
  }
}

async function resolveScimRoleId(ctx: ScimContext, scimBody: any): Promise<string> {
  const requestedRoleName = Array.isArray(scimBody.roles) && scimBody.roles[0]?.value ? String(scimBody.roles[0].value) : null;
  if (requestedRoleName) {
    const role = await queryOne<{ id: string; permissions: unknown }>(`select id, permissions from "Role" where "tenantId"::text = $1 and lower(name) = lower($2) limit 1`, [ctx.tenantId, requestedRoleName]);
    if (role) {
      assertScimAssignableRole(role.permissions);
      return role.id;
    }
  }
  const tenantFeature = await queryOne<{ defaultScimRoleId: string | null; defaultRolePermissions: unknown }>(
    `select f."defaultScimRoleId", r.permissions as "defaultRolePermissions"
       from "TenantFeature" f left join "Role" r on r.id = f."defaultScimRoleId"
      where f."tenantId" = $1 limit 1`,
    [ctx.tenantId],
  );
  if (tenantFeature?.defaultScimRoleId) {
    assertScimAssignableRole(tenantFeature.defaultRolePermissions);
    return tenantFeature.defaultScimRoleId;
  }
  throw new ScimError(400, "No role could be resolved for this user -- send a `roles` value matching an existing Role name, or configure a default SCIM role for this workspace.", "invalidValue");
}
```
  3. Replace `applyScimUserPatch` (lines 211-232):
```ts
async function applyScimUserPatch(ctx: ScimContext, id: string, patch: { name?: string; email?: string; active?: boolean; externalId?: string | null; roleId?: string }) {
  const existing = await queryOne<{ id: string; status: string; email: string | null; roleId: string | null; rolePermissions: unknown }>(
    `select u.id, u.status, u.email, u."roleId", r.permissions as "rolePermissions"
       from "User" u left join "Role" r on r.id = u."roleId"
      where u."tenantId"::text = $1 and u.id::text = $2 and u."deletedAt" is null`,
    [ctx.tenantId, id],
  );
  if (!existing) throw new ScimError(404, "User not found");

  // A1-3 (SEC-9): an administrator's sign-in email and role are managed in the CRM only. Their
  // email can't be changed (that plus "Forgot password" was an account takeover); a role an IdP
  // sends for them (every PUT sends one) is ignored rather than failing the whole sync.
  const targetIsAdmin = isTenantAdminPermissions(existing.rolePermissions);
  const nextEmail = patch.email === undefined ? undefined : patch.email.trim().toLowerCase();
  const emailChanges = nextEmail !== undefined && nextEmail !== String(existing.email ?? "").toLowerCase();
  if (emailChanges && targetIsAdmin) {
    throw new ScimError(403, "SCIM can't change an administrator's email. Change it in Settings › Users.", "mutability");
  }
  const roleId = targetIsAdmin ? undefined : patch.roleId;

  if (patch.name !== undefined || roleId !== undefined) {
    await updateTenantScopedUser(ctx.tenantId, id, { name: patch.name, roleId, status: patch.active === undefined ? undefined : patch.active ? "ACTIVE" : "INACTIVE" });
  } else if (patch.active !== undefined) {
    await updateTenantScopedUser(ctx.tenantId, id, { status: patch.active ? "ACTIVE" : "INACTIVE" });
  }
  if (emailChanges || patch.externalId !== undefined) {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (emailChanges) { values.push(nextEmail); sets.push(`email = $${values.length}`); }
    if (patch.externalId !== undefined) { values.push(patch.externalId); sets.push(`"externalId" = $${values.length}`); }
    values.push(new Date().toISOString()); sets.push(`"updatedAt" = $${values.length}`);
    values.push(ctx.tenantId, id);
    await execute(`update "User" set ${sets.join(", ")} where "tenantId"::text = $${values.length - 1} and id::text = $${values.length}`, values);
  }
  if (emailChanges) {
    // A new address must not inherit what the old one had: signed-in devices, unused reset links
    // (which were mailed to the old address) and remembered devices all end.
    await revokeAllSessionsForUser(id, "SCIM_EMAIL_CHANGED");
    await execute(`update "PasswordResetToken" set "expiresAt" = now() where "userId" = $1 and "tenantId" = $2 and "usedAt" is null and "expiresAt" > now()`, [id, ctx.tenantId]);
    await execute(`delete from "TrustedDevice" where "userId" = $1 and "tenantId" = $2`, [id, ctx.tenantId]);
  }

  const action = patch.active === false && existing.status === "ACTIVE" ? "DEACTIVATE" : "UPDATE";
  await logScimSync(ctx.tenantId, "USER", id, action, { ...patch, ...(targetIsAdmin && patch.roleId !== undefined ? { roleIgnoredForAdministrator: true } : {}) }, "SUCCESS");
}
```
  4. `replaceScimUser` (lines 234-239): the role lookup's 403 must not be swallowed:
```diff
-  const roleId = await resolveScimRoleId(ctx, scimBody).catch(() => undefined);
+  const roleId = await resolveScimRoleId(ctx, scimBody).catch((error) => {
+    if (error instanceof ScimError && error.status === 403) throw error;
+    return undefined;
+  });
```
  5. Replace `applyGroupDefaults` (lines 316-333):
```ts
async function applyGroupDefaults(ctx: ScimContext, teamId: string, userId: string) {
  const team = await queryOne<{ defaultRoleId: string | null; defaultSalesGroupId: string | null; defaultRolePermissions: unknown; memberRolePermissions: unknown }>(
    `select t."defaultRoleId", t."defaultSalesGroupId", dr.permissions as "defaultRolePermissions",
            (select r.permissions from "User" u join "Role" r on r.id = u."roleId" where u."tenantId"::text = $1 and u.id::text = $3) as "memberRolePermissions"
       from "Team" t left join "Role" dr on dr.id = t."defaultRoleId"
      where t."tenantId"::text = $1 and t.id::text = $2`,
    [ctx.tenantId, teamId, userId],
  );
  if (!team) return;
  // A1-3 (SEC-9): a group never makes someone an administrator, and never changes an administrator's role.
  if (team.defaultRoleId && !isTenantAdminPermissions(team.defaultRolePermissions) && !isTenantAdminPermissions(team.memberRolePermissions)) {
    await updateTenantScopedUser(ctx.tenantId, userId, { roleId: team.defaultRoleId });
  }
  if (team.defaultSalesGroupId) {
    await execute(
      `insert into "SalesGroupMember" (id, "groupId", "userId", "tenantId", role, "joinedAt")
       values ($1, $2, $3, $4, 'MEMBER', $5)
       on conflict do nothing`,
      [randomUUID(), team.defaultSalesGroupId, userId, ctx.tenantId, new Date().toISOString()],
    ).catch(() => undefined);
  }
}
```
  6. Replace `setDefaultScimRoleId` (lines 462-464):
```ts
export async function setDefaultScimRoleId(tenantId: string, roleId: string | null) {
  if (roleId) {
    const role = await queryOne<{ permissions: unknown }>(`select permissions from "Role" where "tenantId"::text = $1 and id::text = $2 limit 1`, [tenantId, roleId]);
    if (!role) throw new Error("SCIM_DEFAULT_ROLE_NOT_FOUND");
    if (isTenantAdminPermissions(role.permissions)) throw new Error("SCIM_DEFAULT_ROLE_IS_ADMIN");
  }
  await execute(`update "TenantFeature" set "defaultScimRoleId" = $1, "updatedAt" = $2 where "tenantId" = $3`, [roleId, new Date().toISOString(), tenantId]);
}
```
  7. `src/app/api/admin/scim/default-role/route.ts` PATCH catch block, before `serverError`:
```ts
    if (error instanceof Error && error.message === "SCIM_DEFAULT_ROLE_IS_ADMIN") return badRequest("Pick a role that isn't an administrator role. SCIM can't create administrators.");
    if (error instanceof Error && error.message === "SCIM_DEFAULT_ROLE_NOT_FOUND") return badRequest("That role doesn't exist in this workspace");
```
- [ ] Step 4: Run `npx vitest run tests/scim-admin-protection.test.ts tests/scim.test.ts`. Expected: all pass (11 new + the existing scim tests unchanged).
- [ ] Step 5: Verify:
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - Workspaces already pointing their default SCIM role at an admin role will start getting 403 on provisioning. Find them before deploy: `select f."tenantId", r.name from "TenantFeature" f join "Role" r on r.id = f."defaultScimRoleId" where r.permissions #>> '{modules,admin}' = 'full';` → expected 0 rows; if not, tell that customer to pick a non-admin default role.

---

### Task A1-4: A TOTP code works once; a backup code can't be spent twice in parallel  (fixes: SEC-18 — replay and race parts; encryption of the seed is A1-12)
**Why:** `verifyTotpToken` accepts any code in a ±1-step window with no memory, so a shoulder-surfed or phished code can be reused for ~90 s. `consumeBackupCodeIfValid` selects unused codes and then marks one used with `where id = $2`, so two parallel requests can both succeed with one code.
**Files:**
- Create `migrations/0151_mfa_totp_replay_guard.sql`
- Modify `src/lib/server/totp.ts:81-96` (add `matchTotpStep`, keep `verifyTotpToken`)
- Modify `src/lib/server/mfa.ts:1-8` (imports), `:78-97` (`confirmMfaEnrollment`), `:99-109` (`disableMfa`), `:115-124` (`consumeBackupCodeIfValid`), `:129-143` (`verifyMfaLoginCode`), `:150-167` (`regenerateBackupCodes`), `:216-226` (`resetMfaForUserAsAdmin`)
- Modify `tests/mfa.test.ts` (mock surface: `verifyTotpToken` → `matchTotpStep`; `execute` now returns a row count)
- Test: create `tests/mfa-replay.test.ts`

**Interfaces:**
- Produces `matchTotpStep(secret: string, token: string, windowSteps = 1, atMs = Date.now()): number | null` in `@/lib/server/totp` (the matched RFC 6238 time step, or null). `verifyTotpToken` keeps its signature and becomes `matchTotpStep(...) !== null`.
- Produces column `User."mfaLastTotpStep" bigint` (null = no code used yet).
- `verifyMfaLoginCode`, `disableMfa`, `regenerateBackupCodes`, `confirmMfaEnrollment` keep their signatures.

- [ ] Step 1: Write the failing test — `tests/mfa-replay.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { matchTotpStep } from "@/lib/server/totp";

// Phase A, A1-4 (SEC-18): a TOTP code is accepted once (its time step is claimed atomically), and
// a backup code is marked used only if it was still unused at that moment.
describe("matchTotpStep (RFC 6238 secret \"12345678901234567890\")", () => {
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // base32 of the RFC test key
  it("returns the time step the code belongs to", () => {
    expect(matchTotpStep(secret, "287082", 1, 59_000)).toBe(1); // T=59s -> step 1 -> 287082
  });
  it("still returns the code's own step one step later (drift window)", () => {
    expect(matchTotpStep(secret, "287082", 1, 89_000)).toBe(1);
  });
  it("returns null for a wrong or malformed code", () => {
    expect(matchTotpStep(secret, "000000", 1, 59_000)).toBeNull();
    expect(matchTotpStep(secret, "28708", 1, 59_000)).toBeNull();
  });
});
```
  and a second file for the database side — `tests/mfa-replay-db.test.ts` (separate so `@/lib/server/totp` can be mocked there):
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const totpMocks = vi.hoisted(() => ({
  generateTotpSecret: vi.fn(() => "SECRET123"),
  generateTotpUri: vi.fn(() => "otpauth://totp/test"),
  matchTotpStep: vi.fn(),
  verifyTotpToken: vi.fn(),
  generateBackupCodes: vi.fn(() => ["AAAA-1111"]),
}));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicy: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/totp", () => totpMocks);
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,x") } }));
vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(async (value: string) => `hashed:${value}`),
    compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`),
  },
}));

import { verifyMfaLoginCode, disableMfa } from "@/lib/server/mfa";

const user = { id: "user-1", tenantId: "tenant-a" };

beforeEach(() => {
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
  totpMocks.matchTotpStep.mockReset();
});

describe("TOTP replay", () => {
  it("accepts a code once and records its time step", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    expect(await verifyMfaLoginCode(user, "123456")).toEqual({ valid: true, usedBackupCode: false });
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"mfaLastTotpStep" < $1'), [1234, "user-1"]);
  });

  it("refuses the same code again (no newer step could be claimed) without trying backup codes", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    dbMocks.execute.mockResolvedValueOnce(0); // the claim updated nothing: step 1234 (or later) was already used
    expect(await verifyMfaLoginCode(user, "123456")).toEqual({ valid: false, usedBackupCode: false });
    expect(dbMocks.query).not.toHaveBeenCalled();
  });

  it("disable refuses a replayed code", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123", mfaEnabled: true });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    dbMocks.execute.mockResolvedValueOnce(0);
    await expect(disableMfa(user, "123456")).rejects.toThrow("INVALID_MFA_CODE");
  });

  it("disable forgets the last used step", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123", mfaEnabled: true });
    totpMocks.matchTotpStep.mockReturnValueOnce(1234);
    await disableMfa(user, "123456");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"mfaLastTotpStep" = null'), ["user-1"]);
  });
});

describe("backup code race", () => {
  it("marks a backup code used only while it is still unused", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(null);
    dbMocks.query.mockResolvedValueOnce([{ id: "backup-1", codeHash: "hashed:AAAA-1111" }]);
    expect(await verifyMfaLoginCode(user, "AAAA-1111")).toEqual({ valid: true, usedBackupCode: true });
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringMatching(/where id = \$2 and used = false/), [expect.any(String), "backup-1"]);
  });

  it("the second of two parallel uses fails", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "SECRET123" });
    totpMocks.matchTotpStep.mockReturnValueOnce(null);
    dbMocks.query.mockResolvedValueOnce([{ id: "backup-1", codeHash: "hashed:AAAA-1111" }]);
    dbMocks.execute.mockResolvedValueOnce(0); // the other request marked it used first
    expect(await verifyMfaLoginCode(user, "AAAA-1111")).toEqual({ valid: false, usedBackupCode: false });
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/mfa-replay.test.ts tests/mfa-replay-db.test.ts`. Expected failures: `matchTotpStep is not a function` (first file); in the second, the replay cases return `valid: true` and the backup-code SQL lacks `and used = false`.
- [ ] Step 3: Implementation.
  1. `migrations/0151_mfa_totp_replay_guard.sql`:
```sql
-- Phase A, A1-4 (SEC-18): the RFC 6238 time step of the last TOTP code accepted for this user.
-- A code is accepted only if its step is newer, so a code can't be replayed inside its ±30 s
-- drift window. Null = no code used yet (every existing user; nothing to backfill).
alter table "User" add column if not exists "mfaLastTotpStep" bigint;
```
  2. `src/lib/server/totp.ts` — replace `verifyTotpToken` (lines 81-96) with:
```ts
// Window of ±1 time step (±30s) tolerates ordinary clock drift between the server and the
// user's device. Returns the time step the code matched (so the caller can refuse a replay of
// that step, A1-4 / SEC-18), or null. `atMs` is injectable so tests aren't flaky near a boundary.
export function matchTotpStep(secret: string, token: string, windowSteps = 1, atMs: number = Date.now()): number | null {
  const cleanToken = token.replace(/\s/g, "");
  if (!/^\d{6}$/.test(cleanToken)) return null;
  const step = currentTimeStep(atMs);
  for (let offset = -windowSteps; offset <= windowSteps; offset++) {
    const candidate = hotp(secret, step + offset);
    const a = Buffer.from(candidate);
    const b = Buffer.from(cleanToken);
    if (a.length === b.length && timingSafeEqual(a, b)) return step + offset;
  }
  return null;
}

export function verifyTotpToken(secret: string, token: string, windowSteps = 1, atMs: number = Date.now()): boolean {
  return matchTotpStep(secret, token, windowSteps, atMs) !== null;
}
```
  3. `src/lib/server/mfa.ts`:
     - imports: `import { query, queryOne, execute, queryOneAsSystem, executeAsSystem } from "@/lib/db/query";` (unchanged) and change the totp import to `import { generateTotpSecret, generateTotpUri, matchTotpStep, generateBackupCodes } from "@/lib/server/totp";`
     - add after `hashToken`:
```ts
// A1-4 (SEC-18): a TOTP code is accepted once. The time step it matched is claimed atomically:
// a second use of the same code (or an older one) inside its drift window updates no row.
type TotpCheck = "ACCEPTED" | "REPLAYED" | "NO_MATCH";
async function claimTotpCode(userId: string, secret: string, code: string, system = false): Promise<TotpCheck> {
  const step = matchTotpStep(secret, code);
  if (step === null) return "NO_MATCH";
  const run = system ? executeAsSystem : execute;
  const claimed = await run(
    `update "User" set "mfaLastTotpStep" = $1 where id = $2 and ("mfaLastTotpStep" is null or "mfaLastTotpStep" < $1)`,
    [step, userId],
  );
  return claimed > 0 ? "ACCEPTED" : "REPLAYED";
}
```
     - `confirmMfaEnrollment`: replace `if (!verifyTotpToken(row.mfaSecret, token)) throw new Error("INVALID_MFA_CODE");` with `if ((await claimTotpCode(user.id, row.mfaSecret, token)) !== "ACCEPTED") throw new Error("INVALID_MFA_CODE");`
     - `disableMfa`: replace the verify line with
```ts
  const totp = await claimTotpCode(user.id, row.mfaSecret, token);
  if (totp === "REPLAYED") throw new Error("INVALID_MFA_CODE");
  if (totp === "NO_MATCH" && !(await consumeBackupCodeIfValid(user.id, token))) throw new Error("INVALID_MFA_CODE");
```
       and the reset line to `update "User" set "mfaEnabled" = false, "mfaSecret" = null, "mfaEnrolledAt" = null, "mfaLastTotpStep" = null where id = $1`.
     - `consumeBackupCodeIfValid`:
```ts
async function consumeBackupCodeIfValid(userId: string, rawCode: string): Promise<boolean> {
  const candidates = await query<{ id: string; codeHash: string }>(`select id, "codeHash" from "MfaBackupCode" where "userId" = $1 and used = false`, [userId]);
  for (const candidate of candidates) {
    if (await bcrypt.compare(rawCode.trim().toUpperCase(), candidate.codeHash)) {
      // A1-4 (SEC-18): only the request that flips it from unused wins; a parallel one gets 0 rows.
      const claimed = await execute(`update "MfaBackupCode" set used = true, "usedAt" = $1 where id = $2 and used = false`, [new Date().toISOString(), candidate.id]);
      return claimed > 0;
    }
  }
  return false;
}
```
     - `verifyMfaLoginCode`:
```ts
export async function verifyMfaLoginCode(user: TenantUser, code: string): Promise<{ valid: boolean; usedBackupCode: boolean }> {
  const row = await queryOneAsSystem<{ mfaSecret: string | null }>(`select "mfaSecret" from "User" where id = $1`, [user.id]);
  if (!row?.mfaSecret) return { valid: false, usedBackupCode: false };
  const totp = await claimTotpCode(user.id, row.mfaSecret, code, true);
  if (totp === "ACCEPTED") {
    await createAuditLog(user as any, "MFA_VERIFIED", "USER", user.id, null, null, null).catch(() => undefined);
    return { valid: true, usedBackupCode: false };
  }
  if (totp === "NO_MATCH" && (await consumeBackupCodeIfValid(user.id, code))) {
    await createAuditLog(user as any, "MFA_VERIFIED_WITH_BACKUP_CODE", "USER", user.id, null, null, null).catch(() => undefined);
    return { valid: true, usedBackupCode: true };
  }
  await createAuditLog(user as any, totp === "REPLAYED" ? "MFA_CODE_REPLAYED" : "MFA_VERIFICATION_FAILED", "USER", user.id, null, null, null).catch(() => undefined);
  return { valid: false, usedBackupCode: false };
}
```
     - `regenerateBackupCodes`: replace the verify line with `if ((await claimTotpCode(user.id, row.mfaSecret, token)) !== "ACCEPTED") throw new Error("INVALID_MFA_CODE");`
     - `resetMfaForUserAsAdmin`: add `"mfaLastTotpStep" = null` to its `update "User"` statement.
  4. `tests/mfa.test.ts` — mechanical, because the mock surface changed:
     - in `totpMocks` rename the key `verifyTotpToken: vi.fn()` → `matchTotpStep: vi.fn()`;
     - replace every `totpMocks.verifyTotpToken` with `totpMocks.matchTotpStep`; on it, every `.mockReturnValueOnce(true)` → `.mockReturnValueOnce(1000)` and `.mockReturnValueOnce(false)` → `.mockReturnValueOnce(null)`;
     - in `beforeEach`: `dbMocks.execute.mockReset().mockResolvedValue(undefined)` → `dbMocks.execute.mockReset().mockResolvedValue(1)`;
     - in "clears mfaEnabled/secret, backup codes, and trusted devices on success" the assertion `expect.stringContaining('"mfaEnabled" = false')` still matches (the statement now also sets `"mfaLastTotpStep" = null`).
- [ ] Step 4: Run `npx vitest run tests/mfa-replay.test.ts tests/mfa-replay-db.test.ts tests/mfa.test.ts tests/totp.test.ts`. Expected: all pass.
- [ ] Step 5: Verify:
  - `npm run db:migrate:local` → `Applied 0151_mfa_totp_replay_guard.sql`; `psql "$DATABASE_URL" -c '\d "User"' | /usr/bin/grep mfaLastTotpStep` → `mfaLastTotpStep | bigint`.
  - `npx vitest run tests/auth.test.ts` (login + MFA verify route) → pass.
  - `npx tsc --noEmit -p .` → clean. `npm run lint:crm` → clean.
  - Manual: enable two-factor on a local account, sign out, sign in with a code, sign out, sign in again within 30 s with the same code → "Invalid code"; the next code works. Existing users notice nothing except that a code can't be reused.

---

### Task A1-5: Setting up two-factor needs the current password and can't replace an active factor  (fixes: SEC-8)
**Why:** `POST /api/mfa/enroll/start` overwrites `User.mfaSecret` even when two-factor is on, and confirm then issues new backup codes — so anyone holding a session (stolen cookie, an unlocked counselling-centre PC) can move the victim's two-factor to their own phone. Enrolment now needs the current password, is refused while two-factor is on (turn it off with a code first), ends the account's other sessions, and emails the account holder.
**Files:**
- Modify `src/lib/server/mfa.ts:1-13` (imports, `TenantUser` type), `:66-76` (`startMfaEnrollment`), `:78-97` (`confirmMfaEnrollment`), `:99-109` (`disableMfa`), `:150-167` (`regenerateBackupCodes`)
- Modify `src/app/api/mfa/enroll/start/route.ts` (whole file, 18 lines), `src/app/api/mfa/enroll/confirm/route.ts:19-24`, `src/app/api/mfa/disable/route.ts:18-22`
- Modify `src/components/account/two-factor-section.tsx:46-176` (`EnrollDialog`: a password step before the QR code)
- Modify `tests/mfa.test.ts:132-137` (the "writes a pending secret" case: new argument)
- Test: create `tests/mfa-enrolment-guard.test.ts`

**Interfaces:**
- `startMfaEnrollment(user: { id: string; tenantId: string | null; sessionId?: string | null }, accountEmail: string, currentPassword: string)` — throws `MFA_ALREADY_ENABLED`, `INVALID_CURRENT_PASSWORD`.
- `confirmMfaEnrollment(user, token)` — throws `MFA_ALREADY_ENABLED` as well; when `user.sessionId` is set, revokes every other session (`revokeAllOtherSessions(userId, currentSessionId, revokedBy)`, `sessions.ts:157`).
- `disableMfa(user, token)` — also revokes other sessions.
- `POST /api/mfa/enroll/start` body `{ currentPassword: string }` → 200 `{ secret, otpauthUri, qrCodeDataUri }` | 400 wrong password | 409 already on | 429 too many attempts (5 per 15 min per user).
- Consumes `matchTotpStep` mocks from A1-4 in tests.

- [ ] Step 1: Write the failing test — `tests/mfa-enrolment-guard.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-5 (SEC-8): a session alone must not be enough to move someone's two-factor to a new
// authenticator.
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const totpMocks = vi.hoisted(() => ({
  generateTotpSecret: vi.fn(() => "NEWSECRET"),
  generateTotpUri: vi.fn(() => "otpauth://totp/test"),
  matchTotpStep: vi.fn(),
  verifyTotpToken: vi.fn(),
  generateBackupCodes: vi.fn(() => ["AAAA-1111"]),
}));
const sessionMocks = vi.hoisted(() => ({ revokeAllSessionsForUser: vi.fn(), revokeAllOtherSessions: vi.fn() }));
const emailMocks = vi.hoisted(() => ({ isSystemEmailConfigured: vi.fn(() => true), sendSystemEmail: vi.fn() }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicy: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/totp", () => totpMocks);
vi.mock("@/lib/server/sessions", () => sessionMocks);
vi.mock("@/lib/server/system-email", () => emailMocks);
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,x") } }));
vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(async (value: string) => `hashed:${value}`),
    compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`),
  },
}));

import { startMfaEnrollment, confirmMfaEnrollment, disableMfa } from "@/lib/server/mfa";

const user = { id: "user-1", tenantId: "tenant-a", sessionId: "session-1" };

beforeEach(() => {
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
  totpMocks.matchTotpStep.mockReset();
  sessionMocks.revokeAllOtherSessions.mockReset().mockResolvedValue({ revoked: 1 });
  emailMocks.sendSystemEmail.mockReset().mockResolvedValue(undefined);
});

describe("startMfaEnrollment", () => {
  it("refuses while two-factor is already on, without touching the stored secret", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: true, password: "hashed:pw" });
    await expect(startMfaEnrollment(user, "a@example.com", "pw")).rejects.toThrow("MFA_ALREADY_ENABLED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("refuses a wrong current password", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: false, password: "hashed:pw" });
    await expect(startMfaEnrollment(user, "a@example.com", "wrong")).rejects.toThrow("INVALID_CURRENT_PASSWORD");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("with the right password, stores the pending secret only while two-factor is off", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: false, password: "hashed:pw" });
    const result = await startMfaEnrollment(user, "a@example.com", "pw");
    expect(result.secret).toBe("NEWSECRET");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('and "mfaEnabled" = false'), expect.arrayContaining(["user-1"]));
  });
});

describe("confirmMfaEnrollment", () => {
  it("refuses when two-factor is already on (no new backup codes)", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "S", mfaEnabled: true });
    await expect(confirmMfaEnrollment(user, "123456")).rejects.toThrow("MFA_ALREADY_ENABLED");
    expect(totpMocks.matchTotpStep).not.toHaveBeenCalled();
  });

  it("turning it on ends the account's other sessions and tells the account holder", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ mfaSecret: "S", mfaEnabled: false })
      .mockResolvedValueOnce({ email: "a@example.com", name: "Asha" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    await confirmMfaEnrollment(user, "123456");
    expect(sessionMocks.revokeAllOtherSessions).toHaveBeenCalledWith("user-1", "session-1", "user-1");
    await vi.waitFor(() => expect(emailMocks.sendSystemEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "a@example.com", subject: "Two-factor sign-in was turned on" })));
  });
});

describe("disableMfa", () => {
  it("turning it off ends the account's other sessions and tells the account holder", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ mfaSecret: "S", mfaEnabled: true })
      .mockResolvedValueOnce({ email: "a@example.com", name: "Asha" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    await disableMfa(user, "123456");
    expect(sessionMocks.revokeAllOtherSessions).toHaveBeenCalledWith("user-1", "session-1", "user-1");
    await vi.waitFor(() => expect(emailMocks.sendSystemEmail).toHaveBeenCalledWith(expect.objectContaining({ subject: "Two-factor sign-in was turned off" })));
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/mfa-enrolment-guard.test.ts`. Expected failures: start resolves instead of rejecting (`MFA_ALREADY_ENABLED` not thrown), `revokeAllOtherSessions` never called.
- [ ] Step 3: Implementation.
  1. `src/lib/server/mfa.ts` imports and type:
```diff
-import { revokeAllSessionsForUser } from "@/lib/server/sessions";
+import { revokeAllOtherSessions, revokeAllSessionsForUser } from "@/lib/server/sessions";
+import { isSystemEmailConfigured, sendSystemEmail } from "@/lib/server/system-email";
@@
-type TenantUser = { id: string; tenantId: string | null };
+// sessionId: the request's own session (from requireCurrentUser), kept when other sessions end.
+type TenantUser = { id: string; tenantId: string | null; sessionId?: string | null };
```
  2. Add helpers after `claimTotpCode` (A1-4):
```ts
// A1-5 (SEC-8): a two-factor change ends every other signed-in device and tells the account
// holder, so a change they didn't make is noticed. Best effort: email failures never block it.
async function afterMfaChange(user: TenantUser, change: "ENABLED" | "DISABLED" | "BACKUP_CODES_REGENERATED") {
  if (change !== "BACKUP_CODES_REGENERATED" && user.sessionId) {
    await revokeAllOtherSessions(user.id, user.sessionId, user.id).catch(() => undefined);
  }
  void notifyMfaChange(user.id, change).catch(() => undefined);
}

const MFA_CHANGE_SUBJECT = {
  ENABLED: "Two-factor sign-in was turned on",
  DISABLED: "Two-factor sign-in was turned off",
  BACKUP_CODES_REGENERATED: "New two-factor backup codes were created",
} as const;

async function notifyMfaChange(userId: string, change: keyof typeof MFA_CHANGE_SUBJECT) {
  if (!isSystemEmailConfigured()) return;
  const row = await queryOne<{ email: string | null; name: string | null }>(`select email, name from "User" where id = $1`, [userId]);
  if (!row?.email) return;
  const greeting = row.name ? `Hi ${row.name.split(" ")[0]},` : "Hi,";
  await sendSystemEmail({
    to: row.email,
    subject: MFA_CHANGE_SUBJECT[change],
    text: `${greeting}\n\n${MFA_CHANGE_SUBJECT[change]} on your account just now. Other devices signed in as you were signed out.\n\nIf this wasn't you, reset your password straight away and ask your workspace administrator to reset your two-factor sign-in.\n`,
  });
}
```
  3. Replace `startMfaEnrollment`:
```ts
// A1-5 (SEC-8): needs the current password, and never replaces an active factor -- to move
// two-factor to a new phone, turn it off first (that needs a code from the current one).
export async function startMfaEnrollment(user: TenantUser, accountEmail: string, currentPassword: string) {
  const row = await queryOne<{ mfaEnabled: boolean; password: string | null }>(`select "mfaEnabled", password from "User" where id = $1`, [user.id]);
  if (!row) throw new Error("UNAUTHORIZED");
  if (row.mfaEnabled) throw new Error("MFA_ALREADY_ENABLED");
  if (!currentPassword || !row.password || !(await bcrypt.compare(currentPassword, row.password))) throw new Error("INVALID_CURRENT_PASSWORD");
  const secret = generateTotpSecret();
  // The "mfaEnabled" = false guard also covers a confirm racing this request.
  await execute(`update "User" set "mfaSecret" = $1 where id = $2 and "mfaEnabled" = false`, [secret, user.id]);
  const uri = generateTotpUri(secret, accountEmail);
  const qrCodeDataUri = await QRCode.toDataURL(uri);
  return { secret, otpauthUri: uri, qrCodeDataUri };
}
```
  4. Replace `confirmMfaEnrollment` (it now reads `mfaEnabled` too and refuses when two-factor is already on):
```ts
export async function confirmMfaEnrollment(user: TenantUser, token: string) {
  const row = await queryOne<{ mfaSecret: string | null; mfaEnabled: boolean }>(`select "mfaSecret", "mfaEnabled" from "User" where id = $1`, [user.id]);
  if (row?.mfaEnabled) throw new Error("MFA_ALREADY_ENABLED");
  if (!row?.mfaSecret) throw new Error("MFA_ENROLLMENT_NOT_STARTED");
  if ((await claimTotpCode(user.id, row.mfaSecret, token)) !== "ACCEPTED") throw new Error("INVALID_MFA_CODE");

  const now = new Date().toISOString();
  await execute(`update "User" set "mfaEnabled" = true, "mfaEnrolledAt" = $1 where id = $2 and "mfaEnabled" = false`, [now, user.id]);

  const backupCodes = generateBackupCodes(BACKUP_CODE_COUNT);
  await execute(`delete from "MfaBackupCode" where "userId" = $1`, [user.id]); // clear any codes from a prior enrollment
  for (const code of backupCodes) {
    const codeHash = await bcrypt.hash(code, 10);
    await execute(
      `insert into "MfaBackupCode" (id, "userId", "tenantId", "codeHash", used, "createdAt") values ($1, $2, $3, $4, false, $5)`,
      [randomUUID(), user.id, user.tenantId, codeHash, now],
    );
  }

  await createAuditLog(user as any, "MFA_ENROLLED", "USER", user.id, null, null, null).catch(() => undefined);
  await afterMfaChange(user, "ENABLED");
  return { backupCodes };
}
```
  5. `disableMfa`: after the `createAuditLog(... "MFA_DISABLED" ...)` line add `await afterMfaChange(user, "DISABLED");`. `regenerateBackupCodes`: after its audit line add `await afterMfaChange(user, "BACKUP_CODES_REGENERATED");`.
  6. `src/app/api/mfa/enroll/start/route.ts` (whole file):
```ts
import { NextResponse } from "next/server";
import { requireCurrentUser } from "@/lib/server/auth";
import { startMfaEnrollment } from "@/lib/server/mfa";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { badRequest, conflict, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";

// Step 1 of self-service two-factor set-up: needs the current password (A1-5 / SEC-8) and is
// refused while two-factor is on. Safe to repeat while it's off: a re-call replaces the pending
// secret; mfaEnabled stays false until confirm/route.ts proves it.
export async function POST(request: Request) {
  try {
    const user = await requireCurrentUser(request);
    const limit = await checkRateLimit({ key: `mfa-enroll-start:${user.id}`, limit: 5, windowSeconds: 15 * 60 });
    if (!limit.allowed) return tooManyRequests("Too many attempts. Try again in a few minutes.", limit.resetSeconds);
    const body = await request.json().catch(() => null);
    const currentPassword = typeof body?.currentPassword === "string" ? body.currentPassword : "";
    if (!currentPassword) return badRequest("Enter your current password");
    const result = await startMfaEnrollment(user, user.email, currentPassword);
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "INVALID_CURRENT_PASSWORD") return badRequest("Your current password is wrong");
    if (error instanceof Error && error.message === "MFA_ALREADY_ENABLED") return conflict("Two-factor is already on. To move it to a new phone, turn it off first with a code from your current app, then set it up again.");
    return serverError("Failed to start MFA enrollment", error);
  }
}
```
  (`tooManyRequests(message, retryAfterSeconds?)` is `http.ts:46`; `checkRateLimit` returns `{ allowed, remaining, resetSeconds }`.)
  7. `confirm/route.ts` catch block: add `if (error instanceof Error && error.message === "MFA_ALREADY_ENABLED") return conflict("Two-factor is already on");` (import `conflict`). `disable/route.ts` needs no change (it already passes the full `user`, which carries `sessionId` from `resolveUserFromPayload`, `auth.ts:162-167`).
  8. `two-factor-section.tsx` `EnrollDialog` — a password step first. Replace lines 46-80 (type, state and the auto-start effect) with:
```tsx
type EnrollStep = "password" | "scan" | "backup-codes";

function EnrollDialog({ open, onClose, onEnrolled }: { open: boolean; onClose: () => void; onEnrolled: () => void }) {
    const [step, setStep] = useState<EnrollStep>("password");
    const [password, setPassword] = useState("");
    const [starting, setStarting] = useState(false);
    const [qrCodeDataUri, setQrCodeDataUri] = useState<string | null>(null);
    const [secret, setSecret] = useState<string | null>(null);
    const [code, setCode] = useState("");
    const [confirming, setConfirming] = useState(false);
    const [backupCodes, setBackupCodes] = useState<string[]>([]);
    const [leaving, setLeaving] = useState(false);
    const [startError, setStartError] = useState("");
    const [confirmError, setConfirmError] = useState("");
    useEffect(() => {
        if (!open) return;
        setStep("password");
        setPassword("");
        setStartError("");
        setConfirmError("");
        setSecret(null);
        setQrCodeDataUri(null);
        setCode("");
        setBackupCodes([]);
        setLeaving(false);
        setStarting(false);
    }, [open]);

    // A1-5 (SEC-8): the current password is checked before a QR code is shown.
    const start = async () => {
        if (starting || !password) return;
        setStartError("");
        setStarting(true);
        try {
            const data = await apiFetch<{ secret: string; qrCodeDataUri: string }>("/mfa/enroll/start", {
                method: "POST",
                body: JSON.stringify({ currentPassword: password }),
            });
            setQrCodeDataUri(data.qrCodeDataUri);
            setSecret(data.secret);
            setPassword("");
            setStep("scan");
        } catch (error: any) {
            setStartError(error?.message || "Two-factor set-up couldn't be started");
        } finally {
            setStarting(false);
        }
    };
```
  In the JSX, replace `{step === "scan" ? (` with a password branch first:
```tsx
            {step === "password" ? (
                <form className="space-y-4 py-2" onSubmit={(event) => { event.preventDefault(); void start(); }}>
                    <p className="text-sm text-muted-foreground">Enter your password to set up two-factor sign-in.</p>
                    <div className="space-y-1.5">
                        <Label htmlFor="enroll-password">Current password</Label>
                        <Input id="enroll-password" type="password" autoComplete="current-password" autoFocus disabled={starting}
                            value={password} onChange={(event) => setPassword(event.target.value)} />
                    </div>
                    {startError && <p role="alert" className="break-words text-sm text-destructive">{startError}</p>}
                    <div className="flex justify-end">
                        <Button type="submit" disabled={starting || !password}>
                            {starting && <Loader2 className="size-4 animate-spin" />}
                            Continue
                        </Button>
                    </div>
                </form>
            ) : step === "scan" ? (
```
  and inside the scan branch drop the `starting ? (…spinner…) : startError ? <ErrorState …/> : (` wrapper and its closing `)}`, keeping only the fragment `<> … </>` (QR, manual key, code input, confirm button). `ErrorState` stays imported (still used at line 317).
  9. `tests/mfa.test.ts` "writes a pending secret and returns a QR code data URI" (lines 132-137):
```ts
  it("writes a pending secret and returns a QR code data URI", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: false, password: "hashed:pw" });
    const result = await startMfaEnrollment(user, "user@example.com", "pw");
    expect(result.secret).toBe("SECRET123");
    expect(result.qrCodeDataUri).toContain("data:image/png");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"mfaSecret"'), ["SECRET123", "user-1"]);
  });
```
  and in "confirmMfaEnrollment throws when enrollment was never started" use `mockResolvedValueOnce({ mfaSecret: null, mfaEnabled: false })`.
- [ ] Step 4: Run `npx vitest run tests/mfa-enrolment-guard.test.ts tests/mfa.test.ts tests/mfa-replay-db.test.ts`. Expected: all pass.
- [ ] Step 5: Verify:
  - `npx tsc --noEmit -p .` → clean (the only caller of `startMfaEnrollment` is the start route). `npm run lint:crm` → clean.
  - Manual (local app, My account › Sign-in & security): "Turn on" asks for the password first; a wrong password shows "Your current password is wrong"; the right one shows the QR. With two-factor on, `curl -X POST /api/mfa/enroll/start` (same cookie, JSON `{"currentPassword":"…"}`) → 409. After turning it on, another browser signed in as the same person is signed out.
  - What existing users notice: one extra password prompt when setting up two-factor; an email when it's turned on/off or backup codes are regenerated (only where `SYSTEM_SMTP_HOST` is set).

---

### Task A1-6: Platform admins must have two-factor on before they can act as platform admins  (fixes: SEC-12 — MFA part)
**Why:** Platform admins can impersonate anyone and suspend workspaces, yet two-factor is optional for them (`security-policy.ts:68-74`, login applies the ordinary policy). A phished platform-admin password is a cross-tenant breach. Until the account has two-factor on, the session is treated as an ordinary signed-in user (no platform powers anywhere) and the platform-admin screens show only a "turn on two-factor" page.
**Files:**
- Modify `src/lib/server/auth.ts:126-168` (`resolveUserFromPayload`: one place, so `requirePlatformAdmin`, `requireTenantAdmin`'s platform bypass and `assertModuleAccessForRequest`'s bypass all follow)
- Create `src/components/auth/platform-admin-mfa-setup.tsx`
- Modify `src/components/auth/super-admin-guard.tsx:9-38`
- Modify `scripts/api-regression-smoke.js:98-107` and `:310-314` (skip platform checks when the local platform admin has no two-factor and no waiver)
- Test: create `tests/platform-admin-mfa.test.ts`

**Interfaces:**
- The user object from `getCurrentUser`/`requireCurrentUser`/`getUserFromToken` (and `/api/auth/me`) gains `platformAdminMfaPending: boolean`. When true, `isPlatformAdmin` is `false`.
- Env `ALLOW_PLATFORM_ADMIN_WITHOUT_MFA=true` waives the rule **only when `NODE_ENV !== "production"`** (local development and the API regression smoke). Never set it in production; it has no effect there.

**What existing installs notice:** at the next request after deploy, each platform admin without two-factor sees "Turn on two-factor sign-in" instead of the platform screens; platform-admin APIs answer 403 until they finish. Their own sign-in still works (they need a session to enrol). Tenant users are unaffected.

- [ ] Step 1: Write the failing test — `tests/platform-admin-mfa.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-6 (SEC-12): a platform admin without two-factor has no platform powers.
const fixtures = vi.hoisted(() => ({ getUser: vi.fn(), validate: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: fixtures.getUser }));
vi.mock("@/lib/server/rate-limit", () => ({ assertGeneralRateLimit: vi.fn(), RateLimitExceededError: class extends Error {} }));
vi.mock("@/lib/server/sessions", () => ({ validateSession: fixtures.validate, touchSessionIfStale: vi.fn().mockResolvedValue(undefined) }));

import { getUserFromToken, requirePlatformAdmin, signAuthToken } from "@/lib/server/auth";

const platformAdmin = (mfaEnabled: boolean) => ({
  id: "pa-user", email: "ops@example.invalid", tenantId: null, isPartner: false, isTenantAdmin: false,
  isPlatformAdmin: true, platformAdminId: "pa-1", tenantStatus: "ACTIVE", status: "ACTIVE", deletedAt: null, mfaEnabled,
  role: { permissions: { modules: { admin: "full" }, recordAccess: "ALL", platform: true } },
});
const token = () => signAuthToken({ sub: "pa-user", email: "ops@example.invalid", tenantId: null, sid: "session-1" });
const request = async () => new Request("http://localhost/api/platform-admin/tenants", { headers: { Authorization: `Bearer ${await token()}` } });

beforeEach(() => {
  vi.clearAllMocks();
  fixtures.validate.mockResolvedValue({ valid: true, row: { lastActiveAt: new Date().toISOString() } });
});
afterEach(() => vi.unstubAllEnvs());

describe("platform admin two-factor", () => {
  it("without two-factor: not a platform admin, flagged as pending", async () => {
    fixtures.getUser.mockResolvedValue(platformAdmin(false));
    const user = await getUserFromToken(await token());
    expect(user?.isPlatformAdmin).toBe(false);
    expect(user?.platformAdminMfaPending).toBe(true);
    await expect(requirePlatformAdmin(await request())).rejects.toThrow("FORBIDDEN");
  });

  it("with two-factor: a platform admin", async () => {
    fixtures.getUser.mockResolvedValue(platformAdmin(true));
    const user = await getUserFromToken(await token());
    expect(user?.isPlatformAdmin).toBe(true);
    expect(user?.platformAdminMfaPending).toBe(false);
    await expect(requirePlatformAdmin(await request())).resolves.toMatchObject({ id: "pa-user" });
  });

  it("the development waiver works outside production only", async () => {
    fixtures.getUser.mockResolvedValue(platformAdmin(false));
    vi.stubEnv("ALLOW_PLATFORM_ADMIN_WITHOUT_MFA", "true");
    expect((await getUserFromToken(await token()))?.isPlatformAdmin).toBe(true);
    vi.stubEnv("NODE_ENV", "production");
    expect((await getUserFromToken(await token()))?.isPlatformAdmin).toBe(false);
  });

  it("ordinary tenant users are unaffected", async () => {
    fixtures.getUser.mockResolvedValue({ ...platformAdmin(false), id: "u-1", tenantId: "t-1", isPlatformAdmin: false, platformAdminId: null });
    const user = await getUserFromToken(await signAuthToken({ sub: "u-1", email: "x", tenantId: "t-1", sid: "session-1" }));
    expect(user?.isPlatformAdmin).toBe(false);
    expect(user?.platformAdminMfaPending).toBe(false);
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/platform-admin-mfa.test.ts`. Expected failure: first case `expected true to be false` (isPlatformAdmin).
- [ ] Step 3: Implementation.
  1. `src/lib/server/auth.ts` — add above `resolveUserFromPayload`:
```ts
// A1-6 (SEC-12): platform admins can open and change every workspace, so their platform powers
// need two-factor. Local development (and the API regression smoke) can waive it; production can't.
function platformAdminMfaWaived() {
  return process.env.NODE_ENV !== "production" && process.env.ALLOW_PLATFORM_ADMIN_WITHOUT_MFA === "true";
}
```
  and change the return of `resolveUserFromPayload` (lines 162-167):
```diff
-  return {
-    ...user,
-    isImpersonating: !!payload.isImpersonating,
-    impersonatedBy: payload.impersonatedBy ?? null,
-    sessionId: payload.sid ?? null,
-  };
+  // Until two-factor is on, a platform admin is an ordinary signed-in user: this one switch removes
+  // requirePlatformAdmin, the requireTenantAdmin bypass and the module-access bypass together.
+  const platformAdminMfaPending = !!user.isPlatformAdmin && !user.mfaEnabled && !platformAdminMfaWaived();
+  return {
+    ...user,
+    isPlatformAdmin: platformAdminMfaPending ? false : user.isPlatformAdmin,
+    platformAdminMfaPending,
+    isImpersonating: !!payload.isImpersonating,
+    impersonatedBy: payload.impersonatedBy ?? null,
+    sessionId: payload.sid ?? null,
+  };
```
  Note: `resolveUserFromPayload` already exempts platform admins from the suspended-tenant and status checks *before* this point, using the DB value — unchanged (a platform admin without two-factor can still sign in to enrol).
  2. Create `src/components/auth/platform-admin-mfa-setup.tsx`:
```tsx
"use client";

import { ShieldCheck } from "lucide-react";
import { TwoFactorSection } from "@/components/account/two-factor-section";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/providers/auth-provider";

// A1-6 (SEC-12): shown on every platform-admin screen until the signed-in platform admin has
// two-factor on. The server already treats them as an ordinary user until then.
export function PlatformAdminMfaSetup() {
    const { login, logout } = useAuth();
    return (
        <main className="mx-auto flex min-h-screen w-full max-w-xl flex-col justify-center gap-6 px-4 py-10">
            <div className="space-y-2">
                <h1 className="flex items-center gap-2 text-xl font-semibold">
                    <ShieldCheck className="size-5" aria-hidden />
                    Turn on two-factor sign-in
                </h1>
                <p className="text-sm text-muted-foreground">
                    Platform administrators can open and change every workspace, so a password alone isn&apos;t enough.
                    Set up an authenticator app, then continue.
                </p>
            </div>
            <TwoFactorSection />
            <div className="flex flex-wrap gap-2">
                <Button onClick={() => void login()}>Continue</Button>
                <Button variant="outline" onClick={logout}>Sign out</Button>
            </div>
        </main>
    );
}
```
  3. `src/components/auth/super-admin-guard.tsx`:
```diff
+import { PlatformAdminMfaSetup } from "@/components/auth/platform-admin-mfa-setup";
@@
-            if (user.isPlatformAdmin === false) {
+            if (user.isPlatformAdmin === false && !user.platformAdminMfaPending) {
                 router.push("/dashboard");
             }
@@
-    if (!user || !user.isPlatformAdmin) {
+    if (user?.platformAdminMfaPending) return <PlatformAdminMfaSetup />;
+
+    if (!user || !user.isPlatformAdmin) {
         return null; // Will redirect
     }
```
  (`User` in `src/types/auth.ts` has an index signature, so `user.platformAdminMfaPending` type-checks; no type change needed.)
  4. `scripts/api-regression-smoke.js`: add `u."mfaEnabled"` to the platform-admin select (line 100) and at the top of `platformAdminSmoke`:
```js
  if (!platformAdmin.mfaEnabled && process.env.ALLOW_PLATFORM_ADMIN_WITHOUT_MFA !== "true") {
    console.log("skip platform-admin smoke: the platform admin has no two-factor; run the dev server and this smoke with ALLOW_PLATFORM_ADMIN_WITHOUT_MFA=true");
    return;
  }
```
- [ ] Step 4: Run `npx vitest run tests/platform-admin-mfa.test.ts`. Expected: 4 pass.
- [ ] Step 5: Verify:
  - `npx vitest run tests/auth.test.ts tests/exit-impersonation.test.ts tests/user-role-admin-authorization.test.ts tests/admin-only-routes.test.ts` → pass (their platform-admin fixtures, if any, need `mfaEnabled: true`; if a case fails with 403 for a platform admin, add `mfaEnabled: true` to that fixture — the behaviour change is intended).
  - `/usr/bin/grep -rln "isPlatformAdmin: true" tests | xargs /usr/bin/grep -L "mfaEnabled"` → review each listed test that goes through `getUserFromToken`/`requireCurrentUser` (fixtures passed straight into server functions are unaffected).
  - `npx tsc --noEmit -p .` → clean. `npm run lint:crm` → clean.
  - Manual: locally, without the waiver, sign in as the platform admin → `/platform-admin` shows "Turn on two-factor sign-in"; after enrolling and pressing Continue the overview loads. `GET /api/platform-admin/tenants` before enrolling → 403.
  - Production rollout note: tell every platform admin to have an authenticator app ready for their first sign-in after the deploy.

---

### Task A1-7: Hide the security-policy switches that do nothing  (fixes: ADM-6; the SEC-12 IP part is now A1-16)
> **Amended after owner decision 7:** the sign-in IP allowlist is built in phase A (Task A1-16), so "Enforce IP Restrictions", `allowedIpRanges` and `blockedIpRanges` are **no longer hidden as dead settings**. They stay out of the generic `updateSecurityPolicy` patch below only because A1-16 gives them their own validated save (`saveWorkspaceNetworkPolicy`: CIDR checks, "don't lock yourself out", cache refresh, audit entry); the generic whole-object PATCH from the platform page must not write them unchecked. The old "Enforce IP Restrictions" switch on the platform page goes away with the "Audit & Compliance" card and is replaced by A1-16's "Sign-in networks" card (platform page) and the Settings › Security & compliance › Sign-in networks page (workspace admins). This task still hides the other dead switches: "Enforce Audit Logging", "Log Failed Login Attempts", "Require Login Notifications", and the old `enableTwoFactor` flag. Do A1-7 before A1-16.

**Why:** "Enforce Audit Logging", "Log Failed Login Attempts" and "Require Login Notifications" (and the old `enableTwoFactor` flag) are saved but nothing reads them (`/usr/bin/grep` of `src` outside `security-policy.ts` and the page finds no reader). A customer or salesperson who relies on them believes something happens when it doesn't. Phase A hides them and stops the API from accepting them. Audit logging and failed-login logging are always on, so nothing is lost by hiding their switches. "Enforce IP Restrictions" had the same problem; it becomes real in A1-16 (owner decision 7), which also gives the IP lists their own save path.
**Files:**
- Modify `src/lib/server/security-policy.ts:125-131` (`EDITABLE_FIELDS`) and `:151-156` (the now-unused `JSONB_ARRAY_FIELDS` comment/handling)
- Modify `src/app/platform-admin/security-policies/page.tsx:320-331` (two switches) and `:381-399` (the "Audit & Compliance" card)
- Test: create `tests/security-policy-unenforced.test.ts`

**Interfaces:** `updateSecurityPolicy(tenantIdOrGlobal, patch)` unchanged signature; it now ignores `enableTwoFactor`, `allowedIpRanges`, `blockedIpRanges`, `enforceIpRestrictions`, `enforceAuditLogging`, `logFailedLoginAttempts`, `requireLoginNotifications`. Columns stay in the table (no migration); `getEffectiveSecurityPolicy` still returns them. The three IP columns are written only by A1-16's `saveWorkspaceNetworkPolicy` and read by its `getWorkspaceNetworkPolicy`; the other four stay unread.

- [ ] Step 1: Write the failing test — `tests/security-policy-unenforced.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-7 (SEC-12 / ADM-6): settings that nothing enforces can't be switched on.
const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/query", () => dbMocks);

import { updateSecurityPolicy } from "@/lib/server/security-policy";

beforeEach(() => {
  dbMocks.queryOne.mockReset();
});

describe("updateSecurityPolicy ignores unenforced settings", () => {
  it.each([
    ["enforceIpRestrictions", true],
    ["allowedIpRanges", ["203.0.113.0/24"]],
    ["blockedIpRanges", ["198.51.100.0/24"]],
    ["enforceAuditLogging", false],
    ["logFailedLoginAttempts", false],
    ["requireLoginNotifications", true],
    ["enableTwoFactor", true],
  ])("%s is not written", async (field, value) => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", mfaEnforcementMode: "OPTIONAL" })
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", mfaEnforcementMode: "OPTIONAL" });
    await updateSecurityPolicy("tenant-a", { [field]: value });
    for (const call of dbMocks.queryOne.mock.calls) expect(String(call[0])).not.toContain(`"${field}" =`);
  });

  it("enforced settings in the same save are still written", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", mfaEnforcementMode: "OPTIONAL" })
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a", maxLoginAttempts: 4 });
    await updateSecurityPolicy("tenant-a", { maxLoginAttempts: 4, enforceIpRestrictions: true });
    const update = String(dbMocks.queryOne.mock.calls[1][0]);
    expect(update).toContain('"maxLoginAttempts" = $1');
    expect(update).not.toContain("enforceIpRestrictions");
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/security-policy-unenforced.test.ts`. Expected failure: the `enforceIpRestrictions`, `allowedIpRanges`, … cases fail with `expected 'update "SecurityPolicy" set "enforceIpRestrictions" = $1 …' not to contain '"enforceIpRestrictions" ='`.
- [ ] Step 3: Implementation.
  1. `src/lib/server/security-policy.ts` — replace `EDITABLE_FIELDS`:
```ts
// A1-7 (ADM-6): only settings something enforces can be changed here. "Enforce audit logging",
// "log failed login attempts", "login notifications" and the old enableTwoFactor flag are stored
// columns nothing reads; they are no longer accepted here or shown on the page (audit and
// failed-login logging are always on). The IP restriction and its allow/block lists are real
// (A1-16) but are saved only through saveWorkspaceNetworkPolicy (workspace-networks.ts), which
// validates them; this generic patch never writes them. Re-add a field only together with the
// code that enforces it.
const EDITABLE_FIELDS = [
  "minPasswordLength", "requireUppercase", "requireLowercase", "requireNumbers", "requireSpecialChars",
  "passwordExpiryDays", "preventPasswordReuse", "sessionTimeoutMinutes", "maxConcurrentSessions",
  "enforceSessionTimeout", "maxLoginAttempts", "lockoutDurationMinutes",
  "mfaEnforcementMode", "mfaGracePeriodDays",
  "privilegedActionApprovalRequired", "reassignmentApprovalRequired", "reassignmentLimitCount", "reassignmentLimitWindowDays",
] as const;
```
  and simplify the values line (no jsonb array fields remain editable):
```diff
-  // "allowedIpRanges"/"blockedIpRanges" are jsonb columns storing an array -- a raw array
-  // parameter would be misserialized by node-postgres (see jsonbParam's own doc comment in
-  // db/query.ts). No caller sends these today (latent-only), but a dynamic column-driven patch
-  // like this one is exactly the shape that's easy to miss when a caller eventually does.
-  const JSONB_ARRAY_FIELDS = new Set(["allowedIpRanges", "blockedIpRanges"]);
-  const values: unknown[] = columns.map((key) => (JSONB_ARRAY_FIELDS.has(key) ? jsonbParam(patchValues[key]) : patchValues[key]));
+  // No jsonb column is editable any more (A1-7). If one is added back, wrap it in jsonbParam:
+  // node-postgres misserializes a raw array parameter.
+  const values: unknown[] = columns.map((key) => patchValues[key]);
```
  Remove `jsonbParam` from the `@/lib/db/query` import if nothing else in the file uses it (`/usr/bin/grep -n jsonbParam src/lib/server/security-policy.ts`).
  2. `src/app/platform-admin/security-policies/page.tsx`: delete the "Log Failed Login Attempts (not yet enforced…)" and "Require Login Notifications (not yet enforced)" `PolicySwitch` elements (lines 320-331; keep "Enforce Session Timeout"), and delete the whole "Audit & Compliance" `<Card>` (lines 381-399). Leave the `enforceIpRestrictions`/`enforceAuditLogging`/… keys in the page's local type (lines 39-43): the API still returns them.
- [ ] Step 4: Run `npx vitest run tests/security-policy-unenforced.test.ts tests/security-policy.test.ts`. Expected: all pass.
- [ ] Step 5: Verify:
  - `/usr/bin/grep -n "Enforce IP\|Enforce Audit\|not yet enforced" src/app/platform-admin/security-policies/page.tsx` → no output.
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean (no unused imports left on the page or in `security-policy.ts`).
  - Manual: Platform admin › Security policies shows Password, Session, MFA, Privileged actions and Reassignment cards only (A1-16 then adds a "Sign-in networks" card for workspace policies); saving still works.
  - What existing installs notice: the switches disappear. Any stored values stay in the database untouched (they never did anything). Stored IP lists stay too; A1-16's migration 0152 switches any stored "Enforce IP Restrictions" off, so the allowlist takes effect only when a workspace admin (or a platform admin) saves the Sign-in networks page with restrictions on.

---

### Task A1-8: Secret-at-rest helpers that also read legacy plain text  (fixes: SEC-10 — groundwork for A1-9..A1-13)
**Why:** Five kinds of secrets are stored in plain text. Each is moved to the existing AES-256-GCM helper (`secret-encryption.ts`), but the switch must be safe mid-deploy and before the backfill (A1-13) has run: readers accept both ciphertext and old plain text, writers always store ciphertext. JSON secret bags (SMTP username/password, HTTP headers, integration tokens) are stored as one sealed envelope `{"__enc": "v1:…"}` so even the key names aren't readable, while `{}` keeps meaning "keep what's stored" for the existing upsert.
**Files:**
- Modify `src/lib/server/secret-encryption.ts:1-19` (header comment now describes what is encrypted) and append the helpers after line 53
- Test: create `tests/secret-at-rest-helpers.test.ts`

**Interfaces (all in `@/lib/server/secret-encryption`):**
- `isEncryptedSecret(value: unknown): value is string` — true for `v1:<iv>:<tag>:<data>`.
- `sealSecret(value: string): string` — encrypts; an already-encrypted value is returned unchanged.
- `readStoredSecret(value: string | null | undefined): string | null` — decrypts ciphertext, returns legacy plain text as is, `null`/`""` → `null`.
- `SECRET_JSON_ENVELOPE_KEY = "__enc"`.
- `sealSecretJson(value: unknown): Record<string, unknown>` — `{}` for empty/non-object/all-undefined input; an already-sealed envelope unchanged; otherwise `{ __enc: encrypt(JSON.stringify(value)) }`.
- `isSealedSecretJson(value: unknown): boolean`.
- `openSecretJson<T extends Record<string, unknown>>(stored: unknown): T` — decrypts an envelope, returns legacy plain JSON as is, `{}` for anything else.
- `secretJsonKeys(stored: unknown): string[]` — the key names inside (for "********" masking); `[]` if it can't be decrypted.

- [ ] Step 1: Write the failing test — `tests/secret-at-rest-helpers.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import {
  encryptSecretAtRest,
  isEncryptedSecret,
  isSealedSecretJson,
  openSecretJson,
  readStoredSecret,
  sealSecret,
  sealSecretJson,
  secretJsonKeys,
} from "@/lib/server/secret-encryption";

// Phase A, A1-8 (SEC-10): writers always store ciphertext; readers also accept the plain text
// written before encryption, until the A1-13 backfill has run everywhere.
describe("single secrets", () => {
  it("recognises ciphertext and nothing else", () => {
    expect(isEncryptedSecret(encryptSecretAtRest("x"))).toBe(true);
    expect(isEncryptedSecret("4f1c0a9b")).toBe(false);
    expect(isEncryptedSecret("v1:only-two")).toBe(false);
    expect(isEncryptedSecret(null)).toBe(false);
  });

  it("sealSecret encrypts plain text and leaves ciphertext alone", () => {
    const sealed = sealSecret("api-secret");
    expect(isEncryptedSecret(sealed)).toBe(true);
    expect(sealSecret(sealed)).toBe(sealed);
  });

  it("readStoredSecret reads ciphertext and legacy plain text", () => {
    expect(readStoredSecret(sealSecret("api-secret"))).toBe("api-secret");
    expect(readStoredSecret("legacy-plain")).toBe("legacy-plain");
    expect(readStoredSecret(null)).toBeNull();
    expect(readStoredSecret("")).toBeNull();
  });
});

describe("JSON secret bags", () => {
  it("seals into one envelope that hides the key names", () => {
    const sealed = sealSecretJson({ username: "u", password: "p" });
    expect(Object.keys(sealed)).toEqual(["__enc"]);
    expect(JSON.stringify(sealed)).not.toContain("password");
    expect(isSealedSecretJson(sealed)).toBe(true);
    expect(openSecretJson(sealed)).toEqual({ username: "u", password: "p" });
  });

  it("keeps {} as {} (the upsert's 'keep what is stored' signal)", () => {
    expect(sealSecretJson({})).toEqual({});
    expect(sealSecretJson({ apiKey: undefined })).toEqual({});
    expect(sealSecretJson(null)).toEqual({});
    expect(sealSecretJson(["x"])).toEqual({});
  });

  it("does not double-seal", () => {
    const sealed = sealSecretJson({ apiKey: "k" });
    expect(sealSecretJson(sealed)).toBe(sealed);
  });

  it("opens legacy plain JSON as it is", () => {
    expect(openSecretJson({ headers: { Authorization: "Bearer t" } })).toEqual({ headers: { Authorization: "Bearer t" } });
    expect(openSecretJson(null)).toEqual({});
  });

  it("lists key names for masking, even when sealed", () => {
    expect(secretJsonKeys(sealSecretJson({ username: "u", password: "p" }))).toEqual(["username", "password"]);
    expect(secretJsonKeys({ token: "t" })).toEqual(["token"]);
    expect(secretJsonKeys({ __enc: "v1:bad:bad:bad" })).toEqual([]);
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/secret-at-rest-helpers.test.ts`. Expected failure: `isEncryptedSecret is not a function` / no such export.
- [ ] Step 3: Implementation — append to `src/lib/server/secret-encryption.ts`:
```ts
// ---------------------------------------------------------------------------------------------
// Phase A, A1-8 (SEC-10): helpers for every secret column. Writers always store ciphertext.
// Readers also accept plain text written before encryption existed, so a deploy never breaks a
// live integration; scripts/encrypt-secrets-at-rest.ts (A1-13) then encrypts what is left.
// ---------------------------------------------------------------------------------------------

export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(`${CIPHERTEXT_VERSION}:`) && value.split(":").length === 4;
}

export function sealSecret(value: string): string {
  return isEncryptedSecret(value) ? value : encryptSecretAtRest(value);
}

export function readStoredSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  return isEncryptedSecret(value) ? decryptSecretAtRest(value) : value;
}

// JSON secret bags are stored as one sealed envelope, so key names (e.g. which header carries
// the token) aren't readable either. {} stays {}: the provider upsert reads {} as "keep what is
// stored" (communications.ts).
export const SECRET_JSON_ENVELOPE_KEY = "__enc";

export function isSealedSecretJson(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === SECRET_JSON_ENVELOPE_KEY && isEncryptedSecret((value as Record<string, unknown>)[SECRET_JSON_ENVELOPE_KEY]);
}

export function sealSecretJson(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  if (isSealedSecretJson(value)) return value as Record<string, unknown>;
  const clean = JSON.parse(JSON.stringify(value)) as Record<string, unknown>; // drops undefined values
  if (Object.keys(clean).length === 0) return {};
  return { [SECRET_JSON_ENVELOPE_KEY]: encryptSecretAtRest(JSON.stringify(clean)) };
}

export function openSecretJson<T extends Record<string, unknown> = Record<string, unknown>>(stored: unknown): T {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {} as T;
  if (isSealedSecretJson(stored)) {
    return JSON.parse(decryptSecretAtRest((stored as Record<string, string>)[SECRET_JSON_ENVELOPE_KEY])) as T;
  }
  return stored as T;
}

export function secretJsonKeys(stored: unknown): string[] {
  try {
    return Object.keys(openSecretJson(stored));
  } catch {
    return [];
  }
}
```
  and replace the header comment (lines 3-7) with:
```ts
// Encrypted at rest with this module: Plivo tokens, voice/AI provider keys, marketplace app
// secrets and, since phase A (A1-9..A1-12, SEC-10/SEC-18), API key secrets, communication
// provider and external-integration secretConfig, inbound-webhook signing secrets and TOTP
// seeds. Still plain text (follow-up, see the phase A plan): the telephony webhook secret and
// click-to-call headers in IntegrationSetting(TELEPHONY).config.
```
- [ ] Step 4: Run `npx vitest run tests/secret-at-rest-helpers.test.ts tests/secret-encryption.test.ts`. Expected: all pass.
- [ ] Step 5: Verify: `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean. No behaviour change yet (nothing calls the helpers).

---

### Task A1-9: Encrypt API key secrets  (fixes: SEC-10 — API keys)
**Why:** `ApiKey.secret` and `previousSecret` are stored raw (`api-keys-postgres.ts:74-87`, compared at `:216-231`); one database dump gives full API access to every workspace, including SCIM user admin. A hash would be enough for bearer mode, but the HMAC signed mode (`matchesSignature`, `:224-231`) needs the raw secret to compute the expected signature, so the secret is **encrypted** (AES-256-GCM), not hashed. Decision-free: hashing would break every signed-mode integration.
**Files:**
- Modify `src/lib/repositories/api-keys-postgres.ts:1-7` (import), `:67-103` (`createApiKeyForTenant`), `:154-174` (`rotateApiKeyForTenant`), `:216-231` (`matchesSecret`, `matchesSignature`)
- Modify `tests/api-keys.test.ts:143-155` (rotation test asserts on ciphertext now)
- Test: create `tests/api-keys-encryption.test.ts`

**Interfaces:** No signature changes. `createApiKeyForTenant`/`rotateApiKeyForTenant` still return the plaintext `secret` exactly once. Consumes `sealSecret`, `readStoredSecret` (A1-8).

- [ ] Step 1: Write the failing test — `tests/api-keys-encryption.test.ts`:
```ts
import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecretAtRest, encryptSecretAtRest, isEncryptedSecret } from "@/lib/server/secret-encryption";

// Phase A, A1-9 (SEC-10): API key secrets are encrypted at rest (not hashed: signed mode needs
// the raw secret to compute the HMAC).
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/entitlements", () => ({ assertFeatureEnabled: vi.fn().mockResolvedValue(undefined), isFeatureEnabledForTenant: vi.fn().mockResolvedValue(true) }));
vi.mock("@/lib/server/rate-limit", () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, remaining: 59, resetSeconds: 60 }),
  clientIpFromRequest: vi.fn().mockReturnValue("203.0.113.10"),
}));

import { authenticateApiKeyRequest, createApiKeyForTenant, rotateApiKeyForTenant } from "@/lib/repositories/api-keys-postgres";

const user = { id: "user-1", tenantId: "tenant-a" };
const ctx = { method: "GET", path: "/api/v1/leads", rawBody: "" };
const row = (overrides: Record<string, unknown> = {}) => ({
  id: "key-1", tenantId: "tenant-a", name: "Key", secret: encryptSecretAtRest("current-secret"), previousSecret: null, previousSecretExpiresAt: null,
  permissions: { leads: "full" }, ipAllowlist: null, rateLimitPerMinute: 60, expiresAt: null, lastUsedAt: null, lastUsedIp: null,
  isActive: true, revokedAt: null, createdBy: "user-1", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...overrides,
});

beforeEach(() => {
  dbMocks.queryOne.mockReset();
  dbMocks.execute.mockReset().mockResolvedValue(1);
});

describe("API key secrets at rest", () => {
  it("create stores ciphertext and returns the plaintext once", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row());
    const created = await createApiKeyForTenant(user, { name: "Key" });
    const storedSecret = dbMocks.queryOne.mock.calls[0][1][3];
    expect(isEncryptedSecret(storedSecret)).toBe(true);
    expect(decryptSecretAtRest(storedSecret)).toBe(created.secret);
  });

  it("rotate encrypts both the new secret and a legacy plain-text outgoing one", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row({ secret: "legacy-plain" })).mockResolvedValueOnce(row());
    const rotated = await rotateApiKeyForTenant(user, "key-1");
    const [newSecret, previousSecret] = dbMocks.queryOne.mock.calls[1][1];
    expect(decryptSecretAtRest(newSecret)).toBe(rotated.secret);
    expect(decryptSecretAtRest(previousSecret)).toBe("legacy-plain");
  });

  it("bearer mode works against an encrypted secret", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row());
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).resolves.toMatchObject({ mode: "bearer" });
  });

  it("bearer mode rejects the ciphertext itself as a secret", async () => {
    const stored = encryptSecretAtRest("current-secret");
    dbMocks.queryOne.mockResolvedValueOnce(row({ secret: stored }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: `Bearer key-1.${stored}` } });
    await expect(authenticateApiKeyRequest(request, ctx)).rejects.toMatchObject({ reason: "INVALID_SECRET" });
  });

  it("signed mode works against an encrypted secret and an encrypted previous secret", async () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", "old-secret").update(`${timestamp}.GET./api/v1/leads.`).digest("hex");
    dbMocks.queryOne.mockResolvedValueOnce(row({ previousSecret: encryptSecretAtRest("old-secret"), previousSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { "x-api-key-id": "key-1", "x-api-timestamp": timestamp, "x-api-signature": signature } });
    await expect(authenticateApiKeyRequest(request, ctx)).resolves.toMatchObject({ mode: "signed" });
  });

  it("a legacy plain-text key keeps working until the backfill runs", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(row({ secret: "current-secret" }));
    const request = new Request("http://localhost/api/v1/leads", { headers: { authorization: "Bearer key-1.current-secret" } });
    await expect(authenticateApiKeyRequest(request, ctx)).resolves.toMatchObject({ mode: "bearer" });
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/api-keys-encryption.test.ts`. Expected failures: "create stores ciphertext" (`expected false to be true`), "bearer mode works against an encrypted secret" (`INVALID_SECRET`), the signed-mode case (`INVALID_SIGNATURE`), the rotate case (`Unsupported or corrupt secret ciphertext`).
- [ ] Step 3: Implementation in `src/lib/repositories/api-keys-postgres.ts`.
  1. `import { readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";`
  2. `createApiKeyForTenant`: in the insert values array, `secret,` → `sealSecret(secret),` (the returned `{ ...toPublicApiKey(row), secret }` keeps the plaintext).
  3. `rotateApiKeyForTenant`: the update parameters
```diff
-    [secret, existing.secret, new Date(now.getTime() + ROTATION_GRACE_MS).toISOString(), now.toISOString(), id],
+    // A1-9 (SEC-10): both stored encrypted; the outgoing one may still be legacy plain text.
+    [sealSecret(secret), sealSecret(existing.secret), new Date(now.getTime() + ROTATION_GRACE_MS).toISOString(), now.toISOString(), id],
```
  4. Replace `matchesSecret` and `matchesSignature`:
```ts
// A1-9 (SEC-10): secrets are stored encrypted (legacy rows may still be plain text until the
// A1-13 backfill); compare against the decrypted values. The previous secret counts only inside
// its rotation grace window.
function storedSecrets(row: ApiKeyRow) {
  const current = readStoredSecret(row.secret);
  const previousLive = !!row.previousSecret && !!row.previousSecretExpiresAt && new Date(row.previousSecretExpiresAt).getTime() > Date.now();
  return { current, previous: previousLive ? readStoredSecret(row.previousSecret) : null };
}

function matchesSecret(candidate: string, row: ApiKeyRow) {
  const { current, previous } = storedSecrets(row);
  if (current && safeEqualUtf8(candidate, current)) return true;
  return !!previous && safeEqualUtf8(candidate, previous);
}

function matchesSignature(signature: string, timestamp: string, method: string, path: string, rawBody: string, row: ApiKeyRow) {
  const signedPayload = `${timestamp}.${method.toUpperCase()}.${path}.${rawBody}`;
  const { current, previous } = storedSecrets(row);
  if (current && safeEqualHex(hmacHex(current, signedPayload), signature)) return true;
  return !!previous && safeEqualHex(hmacHex(previous, signedPayload), signature);
}
```
  5. `tests/api-keys.test.ts` rotation case (lines 143-155):
```diff
-      expect(rotated.secret).not.toBe("old-secret");
-      const updateCall = dbMocks.queryOne.mock.calls[1];
-      expect(updateCall[1]).toContain("old-secret"); // previousSecret param carries the outgoing secret
+      expect(rotated.secret).not.toBe("old-secret");
+      const updateCall = dbMocks.queryOne.mock.calls[1];
+      expect(decryptSecretAtRest(updateCall[1][1])).toBe("old-secret"); // previousSecret param carries the outgoing secret, encrypted (A1-9)
```
  with `import { decryptSecretAtRest } from "@/lib/server/secret-encryption";` at the top of that file.
- [ ] Step 4: Run `npx vitest run tests/api-keys-encryption.test.ts tests/api-keys.test.ts`. Expected: all pass (the old tests use plain-text rows, which still authenticate — the legacy path).
- [ ] Step 5: Verify:
  - `npx vitest run tests/marketplace-inbound.test.ts tests/scim.test.ts` → pass (other API-key consumers).
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - Manual (local): create an API key in Settings › API keys, then `psql "$DATABASE_URL" -c "select left(secret, 3) from \"ApiKey\" order by \"createdAt\" desc limit 1"` → `v1:`; `curl -H "Authorization: Bearer <id>.<secret>" http://localhost:3000/api/v1/leads` → 200.
  - Existing customers notice nothing: old keys keep working (legacy read) and are encrypted by A1-13.

---

### Task A1-10: Encrypt communication-provider and external-integration secrets  (fixes: SEC-10 — SMTP/HTTP provider passwords and headers, ExternalIntegration.secretConfig)
**Why:** `CommunicationProviderConfig.secretConfig` (SMTP username/password, HTTP-provider auth headers) and `ExternalIntegration.secretConfig` (API key, bearer token, basic-auth password) are plain JSONB. Leaked, they let someone send mail as the institution or call its ERP. They are stored as a sealed envelope and opened only where a message is actually sent or a push is made.
**Files:**
- Modify `src/lib/server/communications.ts:1-12` (import), `:137-140` (`redactProvider`), `:167-211` (`upsertCommunicationProviderForTenant` parameter at `:196`), `:966-984` (`getProviderForMessage`)
- Modify `src/lib/repositories/external-integrations-postgres.ts:1-4` (import), `:73` and `:107` (writes), `:281-290` (`loadActiveIntegration`)
- Test: create `tests/provider-secrets-at-rest.test.ts`

**Interfaces:**
- Produces `export function withOpenProviderSecrets<T extends { secretConfig?: unknown }>(row: T | null): (T & { secretConfig: Record<string, any> }) | null` in `communications.ts` (used by `getProviderForMessage`, exported for the test).
- `sendSmtpEmail`/`sendGenericHttp` keep reading `provider.secretConfig.username/password/headers` — they now receive the opened values. (If SEC-3's nodemailer replacement lands first or later, it reads the same `provider.secretConfig`, so no conflict.)
- Upsert semantics unchanged: sending `secretConfig: {}` keeps the stored secret.

- [ ] Step 1: Write the failing test — `tests/provider-secrets-at-rest.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSealedSecretJson, openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";

// Phase A, A1-10 (SEC-10): provider and integration credentials are stored sealed and opened only
// to send.
const queryMock = vi.fn();
const queryOneMock = vi.fn();
const executeMock = vi.fn();
vi.mock("@/lib/db/query", () => ({
  query: queryMock, queryOne: queryOneMock, execute: executeMock,
  queryAsSystem: queryMock, queryOneAsSystem: queryOneMock, executeAsSystem: executeMock,
  jsonbParam: (value: unknown) => value,
}));
vi.mock("@/lib/server/usage-limits", () => ({ reserveMonthlyMessage: vi.fn(async () => true) }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn(async () => null) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn(async () => []) }));
vi.mock("@/lib/server/next-best-action", () => ({ refreshNextBestActionsForRecord: vi.fn(async () => null) }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined), assertModuleEnabled: vi.fn(async () => undefined) }));

const admin = { id: "admin-1", tenantId: "tenant-1" };

beforeEach(() => {
  queryMock.mockReset();
  queryOneMock.mockReset();
  executeMock.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("communication providers", () => {
  it("upsert stores a sealed secretConfig", async () => {
    queryOneMock.mockImplementationOnce(async (_sql: string, params: unknown[]) => ({ id: "p-1", tenantId: "tenant-1", channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: params[6], isActive: true }));
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    const result = await upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: { username: "u", password: "p" } } as any);
    const stored = queryOneMock.mock.calls[0][1][6];
    expect(isSealedSecretJson(stored)).toBe(true);
    expect(openSecretJson(stored)).toEqual({ username: "u", password: "p" });
    expect(result.secretConfig).toEqual({ username: "********", password: "********" });
  });

  it("an empty secretConfig still means 'keep the stored one'", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "p-1", secretConfig: sealSecretJson({ password: "p" }) });
    const { upsertCommunicationProviderForTenant } = await import("@/lib/server/communications");
    await upsertCommunicationProviderForTenant(admin, { channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: {} } as any);
    expect(queryOneMock.mock.calls[0][1][6]).toEqual({});
  });

  it("list masks the real key names of a sealed secretConfig", async () => {
    queryMock.mockResolvedValueOnce([{ id: "p-1", channel: "EMAIL", providerType: "SMTP", name: "SMTP", config: {}, secretConfig: sealSecretJson({ username: "u", password: "p" }) }]);
    const { listCommunicationProvidersForTenant } = await import("@/lib/server/communications");
    const rows = await listCommunicationProvidersForTenant(admin);
    expect(rows[0].secretConfig).toEqual({ username: "********", password: "********" });
  });

  it("the sending path opens sealed and legacy secretConfig alike", async () => {
    const { withOpenProviderSecrets } = await import("@/lib/server/communications");
    expect(withOpenProviderSecrets({ id: "p-1", secretConfig: sealSecretJson({ headers: { Authorization: "Bearer t" } }) })?.secretConfig).toEqual({ headers: { Authorization: "Bearer t" } });
    expect(withOpenProviderSecrets({ id: "p-1", secretConfig: { password: "legacy" } })?.secretConfig).toEqual({ password: "legacy" });
    expect(withOpenProviderSecrets(null)).toBeNull();
  });
});

describe("external integrations", () => {
  it("create stores a sealed secretConfig", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "i-1" });
    const { createExternalIntegrationForTenant } = await import("@/lib/repositories/external-integrations-postgres");
    await createExternalIntegrationForTenant(admin, { name: "ERP", endpointUrl: "https://erp.example/leads", authType: "BEARER", config: { payloadTemplate: "{}" }, secretConfig: { bearerToken: "real-token" } });
    const stored = queryOneMock.mock.calls[0][1][8];
    expect(isSealedSecretJson(stored)).toBe(true);
    expect(openSecretJson(stored)).toEqual({ bearerToken: "real-token" });
  });

  it("a push sends the opened token", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
    queryOneMock
      .mockResolvedValueOnce({ id: "i-1", tenantId: "tenant-1", endpointUrl: "https://erp.example/leads", httpMethod: "POST", authType: "BEARER", config: { payloadTemplate: "{}" }, secretConfig: sealSecretJson({ bearerToken: "real-token" }), isActive: true })
      .mockResolvedValueOnce({ id: "attempt-1", status: "SUCCESS" });
    const { pushExternalIntegration } = await import("@/lib/repositories/external-integrations-postgres");
    await pushExternalIntegration(admin, "i-1", {});
    expect(fetchMock).toHaveBeenCalledWith("https://erp.example/leads", expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer real-token" }) }));
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/provider-secrets-at-rest.test.ts`. Expected failures: stored values are plain objects (`expected false to be true`), the list shows `{ __enc: "********" }`, `withOpenProviderSecrets` is not exported, and the push sends `Bearer ` with no token.
- [ ] Step 3: Implementation.
  1. `src/lib/server/communications.ts`: `import { openSecretJson, sealSecretJson, secretJsonKeys } from "@/lib/server/secret-encryption";`
```diff
 function redactProvider(row: any) {
-  const secretKeys = Object.keys(row.secretConfig ?? {});
+  // A1-10: secretConfig is a sealed envelope; mask the real key names inside it.
+  const secretKeys = secretJsonKeys(row.secretConfig);
   return { ...row, secretConfig: secretKeys.length ? Object.fromEntries(secretKeys.map((key) => [key, "********"])) : {} };
 }
+
+// A1-10 (SEC-10): the only place provider credentials are opened -- right before sending.
+export function withOpenProviderSecrets<T extends { secretConfig?: unknown }>(row: T | null): (T & { secretConfig: Record<string, any> }) | null {
+  if (!row) return null;
+  return { ...row, secretConfig: openSecretJson(row.secretConfig) };
+}
```
     in `upsertCommunicationProviderForTenant`'s parameter list: `input.secretConfig ?? {},` → `sealSecretJson(input.secretConfig ?? {}),` (`{}` stays `{}`, so the `case when excluded."secretConfig" = '{}'::jsonb` keep-stored rule is unchanged).
     `getProviderForMessage`: wrap both returns — `return withOpenProviderSecrets(await queryOne<any>(…))` for the `providerConfigId` branch and the fallback branch.
  2. `src/lib/repositories/external-integrations-postgres.ts`: `import { openSecretJson, sealSecretJson } from "@/lib/server/secret-encryption";`
     - line 73 `normalizeSecretConfig(payload.secretConfig),` → `sealSecretJson(normalizeSecretConfig(payload.secretConfig)),`
     - line 107 `setColumn("secretConfig", normalizeSecretConfig(payload.secretConfig));` → `setColumn("secretConfig", sealSecretJson(normalizeSecretConfig(payload.secretConfig)));`
     - `loadActiveIntegration` return: `return { ...integration, secretConfig: openSecretJson<IntegrationSecretConfig>(integration.secretConfig) };`
- [ ] Step 4: Run `npx vitest run tests/provider-secrets-at-rest.test.ts tests/communications.test.ts`. Expected: all pass (the existing HTTP-connector test uses a legacy plain `secretConfig`, which still opens as is).
- [ ] Step 5: Verify:
  - `npx vitest run tests/data-platform-module-gate.test.ts tests/marketing-communications-module-gate.test.ts` → pass.
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - Manual (local): Settings › Integrations › Messaging: save an SMTP provider with a password → `psql "$DATABASE_URL" -c "select \"secretConfig\" from \"CommunicationProviderConfig\" order by \"updatedAt\" desc limit 1"` → `{"__enc": "v1:…"}`; the UI still shows `username/password: ********`; a test send still delivers (use a local SMTP catcher).
  - Existing customers notice nothing; old rows are opened as legacy JSON until A1-13 seals them.

---

### Task A1-11: Encrypt the inbound-webhook signing secrets  (fixes: SEC-10 — inbound webhook secret)
**Why:** `IntegrationSetting(type = 'INBOUND_WEBHOOK').config.currentSecret/previousSecret` are plain text (`inbound-webhooks.ts:28-41`, `:59-75`). Whoever reads them can inject leads into that workspace (and fire its automations). They are stored with `sealSecret` and opened only to verify a signature or to show the admin the current secret (the settings screen still shows it so it can be copied into the sending tool).
**Files:**
- Modify `src/lib/server/inbound-webhooks.ts:1-4` (import), `:28-41` (`ensureInboundWebhookSetting`), `:47-57` (`getInboundWebhookSettingsForTenant`), `:59-75` (`rotateInboundWebhookSecret`), `:103-125` (`verifyInboundWebhookRequest`); also update the stale comment at `:43-46` ("plaintext at rest everywhere…")
- Modify `tests/inbound-webhooks.test.ts:185-197` (rotation assertion now on ciphertext)
- Test: create `tests/inbound-webhook-secrets-at-rest.test.ts`

**Interfaces:** No signature changes. Settings GET/rotate responses still return the plaintext `currentSecret`. Consumes `sealSecret`, `readStoredSecret` (A1-8).

- [ ] Step 1: Write the failing test — `tests/inbound-webhook-secrets-at-rest.test.ts`:
```ts
import { createHmac } from "crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecretAtRest, encryptSecretAtRest, isEncryptedSecret } from "@/lib/server/secret-encryption";

// Phase A, A1-11 (SEC-10): inbound-webhook signing secrets are encrypted at rest.
const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), createLeadForTenant: vi.fn() }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined), assertModuleEnabled: vi.fn(async () => undefined) }));

import { getInboundWebhookSettingsForTenant, rotateInboundWebhookSecret, verifyInboundWebhookRequest } from "@/lib/server/inbound-webhooks";

const admin = { id: "admin-1", tenantId: "tenant-a" };
const sign = (secret: string, timestamp: string, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

beforeEach(() => {
  dbMocks.queryOne.mockReset();
});

describe("inbound webhook secrets at rest", () => {
  it("a first-time setting is created with an encrypted secret, and the admin sees the plaintext", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce(null) // no setting yet
      .mockImplementationOnce(async (_sql: string, params: any[]) => ({ id: "s-1", config: params[2], isActive: true }));
    const settings = await getInboundWebhookSettingsForTenant(admin);
    const storedConfig = dbMocks.queryOne.mock.calls[1][1][2];
    expect(isEncryptedSecret(storedConfig.currentSecret)).toBe(true);
    expect(decryptSecretAtRest(storedConfig.currentSecret)).toBe(settings.currentSecret);
    expect(settings.currentSecret).toMatch(/^[0-9a-f]{48}$/);
  });

  it("rotation stores both secrets encrypted, including a legacy plain-text outgoing one", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "s-1", config: { currentSecret: "legacy-plain" }, isActive: true })
      .mockImplementationOnce(async (_sql: string, params: any[]) => ({ id: "s-1", config: params[0], isActive: true }));
    const rotated = await rotateInboundWebhookSecret(admin);
    const next = dbMocks.queryOne.mock.calls[1][1][0];
    expect(decryptSecretAtRest(next.currentSecret)).toBe(rotated.currentSecret);
    expect(decryptSecretAtRest(next.previousSecret)).toBe("legacy-plain");
  });

  it("verifies signatures against encrypted current and previous secrets", async () => {
    const timestamp = String(Math.floor(Date.now() / 1000));
    dbMocks.queryOne.mockResolvedValue({
      id: "s-1", isActive: true,
      config: { currentSecret: encryptSecretAtRest("new-secret"), previousSecret: encryptSecretAtRest("old-secret"), previousSecretExpiresAt: new Date(Date.now() + 60_000).toISOString() },
    });
    expect(await verifyInboundWebhookRequest("tenant-a", "{}", { timestamp, signature: sign("new-secret", timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
    expect(await verifyInboundWebhookRequest("tenant-a", "{}", { timestamp, signature: sign("old-secret", timestamp, "{}") })).toEqual({ ok: true, mode: "hmac" });
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/inbound-webhook-secrets-at-rest.test.ts`. Expected failures: the stored secret isn't encrypted (`expected false to be true`); rotation's `decryptSecretAtRest` throws `Unsupported or corrupt secret ciphertext`; verification returns `INVALID_SIGNATURE`.
- [ ] Step 3: Implementation in `src/lib/server/inbound-webhooks.ts`.
  1. `import { readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";`
  2. `ensureInboundWebhookSetting`: `const config: InboundWebhookConfig = { currentSecret: sealSecret(randomBytes(24).toString("hex")), previousSecret: null, previousSecretExpiresAt: null };`
  3. `getInboundWebhookSettingsForTenant`: replace the comment at lines 43-46 with `// Admin-facing read: returns the live secret so the admin can copy it into the sending tool. Stored encrypted (A1-11 / SEC-10).` and return `currentSecret: readStoredSecret(setting.config.currentSecret),`.
  4. `rotateInboundWebhookSecret`:
```diff
-  const nextConfig: InboundWebhookConfig = {
-    currentSecret: randomBytes(24).toString("hex"),
-    previousSecret: setting.config.currentSecret,
+  const freshSecret = randomBytes(24).toString("hex");
+  const nextConfig: InboundWebhookConfig = {
+    currentSecret: sealSecret(freshSecret),
+    previousSecret: setting.config.currentSecret ? sealSecret(setting.config.currentSecret) : null,
     previousSecretExpiresAt: new Date(now.getTime() + ROTATION_GRACE_MS).toISOString(),
   };
@@
-  return { currentSecret: nextConfig.currentSecret, hasPreviousSecret: true, previousSecretExpiresAt: nextConfig.previousSecretExpiresAt, isActive: updated.isActive };
+  return { currentSecret: freshSecret, hasPreviousSecret: true, previousSecretExpiresAt: nextConfig.previousSecretExpiresAt, isActive: updated.isActive };
```
  5. `verifyInboundWebhookRequest`:
```diff
-  if (!setting?.isActive || !setting.config?.currentSecret) return { ok: false, reason: "NOT_CONFIGURED" };
+  const currentSecret = readStoredSecret(setting?.config?.currentSecret);
+  if (!setting?.isActive || !currentSecret) return { ok: false, reason: "NOT_CONFIGURED" };
 
   const signedPayload = `${headers.timestamp}.${rawBody}`;
-  const expectedCurrent = hmacHex(setting.config.currentSecret, signedPayload);
+  const expectedCurrent = hmacHex(currentSecret, signedPayload);
   if (safeEqualHex(expectedCurrent, headers.signature)) return { ok: true, mode: "hmac" };
 
-  const previousSecret = setting.config.previousSecret;
+  const previousSecret = readStoredSecret(setting.config.previousSecret);
```
  6. `tests/inbound-webhooks.test.ts` rotation case: replace `expect(updateCall[1][0].previousSecret).toBe(SECRET);` with `expect(decryptSecretAtRest(updateCall[1][0].previousSecret)).toBe(SECRET);` and `expect(updateCall[1][0].currentSecret).not.toBe(SECRET);` with `expect(decryptSecretAtRest(updateCall[1][0].currentSecret)).not.toBe(SECRET);`, adding `import { decryptSecretAtRest } from "@/lib/server/secret-encryption";`.
- [ ] Step 4: Run `npx vitest run tests/inbound-webhook-secrets-at-rest.test.ts tests/inbound-webhooks.test.ts`. Expected: all pass (existing verification tests use plain-text secrets → legacy path).
- [ ] Step 5: Verify:
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - `scripts/api-regression-smoke.js:270-277` reads `currentSecret` from the settings **API** (plaintext) and signs with it — it keeps working; run it against the local dev server if you have it set up.
  - Existing customers notice nothing; their configured sending tools keep the same secret.

---

### Task A1-12: Encrypt TOTP seeds  (fixes: SEC-18 — plaintext seed part)
**Why:** `User.mfaSecret` holds the raw base32 seed (`mfa.ts:72`); a database dump or backup gives the second factor for every user. After A1-4 every code check goes through one function (`claimTotpCode`), so the seed is sealed where it is written and opened in that one place.
**Files:**
- Modify `src/lib/server/mfa.ts` imports, `startMfaEnrollment` (the `update "User" set "mfaSecret"` statement), `claimTotpCode` (added in A1-4)
- Modify `tests/mfa.test.ts` "writes a pending secret and returns a QR code data URI" (as changed in A1-5): the stored value is now ciphertext
- Modify `tests/mfa-enrolment-guard.test.ts` "with the right password, stores the pending secret…" only if it asserts the raw secret (as written in A1-5 it uses `expect.arrayContaining(["user-1"])`, so no change)
- Test: create `tests/mfa-secret-at-rest.test.ts`

**Interfaces:** Unchanged. `startMfaEnrollment` still returns the plaintext `secret` (shown once for manual entry). Depends on A1-4, A1-5, A1-8.

- [ ] Step 1: Write the failing test — `tests/mfa-secret-at-rest.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decryptSecretAtRest, encryptSecretAtRest, isEncryptedSecret } from "@/lib/server/secret-encryption";

// Phase A, A1-12 (SEC-18): TOTP seeds are encrypted at rest; legacy plain seeds still verify.
const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const totpMocks = vi.hoisted(() => ({
  generateTotpSecret: vi.fn(() => "JBSWY3DPEHPK3PXP"),
  generateTotpUri: vi.fn(() => "otpauth://totp/test"),
  matchTotpStep: vi.fn(),
  verifyTotpToken: vi.fn(),
  generateBackupCodes: vi.fn(() => ["AAAA-1111"]),
}));
vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/security-policy", () => ({ getEffectiveSecurityPolicy: vi.fn() }));
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/totp", () => totpMocks);
vi.mock("qrcode", () => ({ default: { toDataURL: vi.fn(async () => "data:image/png;base64,x") } }));
vi.mock("bcryptjs", () => ({
  default: {
    hash: vi.fn(async (value: string) => `hashed:${value}`),
    compare: vi.fn(async (value: string, hash: string) => hash === `hashed:${value}`),
  },
}));

import { startMfaEnrollment, verifyMfaLoginCode } from "@/lib/server/mfa";

const user = { id: "user-1", tenantId: "tenant-a" };

beforeEach(() => {
  dbMocks.queryOne.mockReset();
  dbMocks.query.mockReset().mockResolvedValue([]);
  dbMocks.execute.mockReset().mockResolvedValue(1);
  totpMocks.matchTotpStep.mockReset();
});

describe("TOTP seeds at rest", () => {
  it("enrolment stores the seed encrypted and shows the plaintext once", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaEnabled: false, password: "hashed:pw" });
    const result = await startMfaEnrollment(user, "a@example.com", "pw");
    const stored = dbMocks.execute.mock.calls[0][1][0];
    expect(isEncryptedSecret(stored)).toBe(true);
    expect(decryptSecretAtRest(stored)).toBe(result.secret);
  });

  it("codes are checked against the decrypted seed", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: encryptSecretAtRest("JBSWY3DPEHPK3PXP") });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    expect((await verifyMfaLoginCode(user, "123456")).valid).toBe(true);
    expect(totpMocks.matchTotpStep).toHaveBeenCalledWith("JBSWY3DPEHPK3PXP", "123456");
  });

  it("a legacy plain seed still works until the backfill runs", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ mfaSecret: "JBSWY3DPEHPK3PXP" });
    totpMocks.matchTotpStep.mockReturnValueOnce(1000);
    expect((await verifyMfaLoginCode(user, "123456")).valid).toBe(true);
    expect(totpMocks.matchTotpStep).toHaveBeenCalledWith("JBSWY3DPEHPK3PXP", "123456");
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/mfa-secret-at-rest.test.ts`. Expected failures: the stored seed is the plain `JBSWY3DPEHPK3PXP` (`expected false to be true`); `matchTotpStep` is called with the ciphertext.
- [ ] Step 3: Implementation in `src/lib/server/mfa.ts`:
  1. `import { readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";`
  2. `startMfaEnrollment`: `await execute(\`update "User" set "mfaSecret" = $1 where id = $2 and "mfaEnabled" = false\`, [sealSecret(secret), user.id]);` (the returned `secret` stays plaintext).
  3. `claimTotpCode`: first line becomes
```ts
  // A1-12 (SEC-18): the seed is stored encrypted (legacy rows may still be plain until A1-13).
  const step = matchTotpStep(readStoredSecret(secret) ?? "", code);
```
  4. `tests/mfa.test.ts` "writes a pending secret…": replace `expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining('"mfaSecret"'), ["SECRET123", "user-1"]);` with
```ts
    const [sql, params] = dbMocks.execute.mock.calls[0];
    expect(sql).toContain('"mfaSecret"');
    expect(decryptSecretAtRest(params[0])).toBe("SECRET123");
    expect(params[1]).toBe("user-1");
```
  and add `import { decryptSecretAtRest } from "@/lib/server/secret-encryption";`.
- [ ] Step 4: Run `npx vitest run tests/mfa-secret-at-rest.test.ts tests/mfa.test.ts tests/mfa-replay-db.test.ts tests/mfa-enrolment-guard.test.ts`. Expected: all pass (the other files mock `matchTotpStep`, so a plain `"SECRET123"`/`"S"` seed passes through `readStoredSecret` unchanged).
- [ ] Step 5: Verify:
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - Manual (local): turn two-factor on → `psql "$DATABASE_URL" -c "select left(\"mfaSecret\", 3) from \"User\" where \"mfaEnabled\" order by \"mfaEnrolledAt\" desc limit 1"` → `v1:`; sign out and in with a code → works.
  - Important: `MARKETPLACE_SECRET_ENCRYPTION_KEY` must never change without a re-encrypt step — after this task, losing it locks every two-factor user out (admins can still reset two-factor). See Risks.

---

### Task A1-13: One-off backfill that encrypts every existing plain-text secret  (fixes: SEC-10, SEC-18 — existing data)
**Why:** A1-9..A1-12 encrypt on write and read legacy plain text, so existing rows stay readable in a dump until something rewrites them. A SQL migration can't do this (the key lives in the app's environment, not the database), so a small idempotent TypeScript backfill runs once after the deploy, with a dry-run mode, and a real-database smoke proves it.
**Files:**
- Create `src/lib/server/secret-backfill.ts`
- Create `scripts/encrypt-secrets-at-rest.ts` (the operator command)
- Create `scripts/secrets-at-rest-smoke.ts` (CI runs every `scripts/*-smoke.ts`)

**Interfaces:**
- Produces `encryptPlaintextSecrets(options?: { tenantId?: string; dryRun?: boolean }): Promise<SecretBackfillCounts>` with `type SecretBackfillCounts = { apiKeys: number; communicationProviders: number; externalIntegrations: number; inboundWebhooks: number; totpSeeds: number }` (rows changed, or that would change in dry-run).
- Every update is optimistic (`where id = $x and <column> = <the value read>`), so a row rewritten by the app in between is skipped, never clobbered. Running it twice changes nothing the second time.
- Consumes `sealSecret`, `sealSecretJson`, `openSecretJson`, `isEncryptedSecret`, `isSealedSecretJson` (A1-8); `queryAsSystem`, `executeAsSystem` (`src/lib/db/query.ts:193`; system pool, no tenant RLS, the same pool the migrations' owner role uses).

- [ ] Step 1: Write the failing smoke — `scripts/secrets-at-rest-smoke.ts`:
```ts
/**
 * Local-only real-database check for the phase A secret backfill (A1-13 / SEC-10, SEC-18):
 * plain-text API key secrets, provider and integration secretConfig, inbound-webhook secrets and
 * TOTP seeds in a temporary workspace are encrypted, still read back to the same values, and a
 * second run changes nothing. Temporary tenant, removed afterwards.
 * Run: npx tsx scripts/secrets-at-rest-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { encryptPlaintextSecrets } from "../src/lib/server/secret-backfill";
import { isEncryptedSecret, isSealedSecretJson, openSecretJson, readStoredSecret } from "../src/lib/server/secret-encryption";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Secrets at rest smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke', '{"recordAccess":"OWN"}', now())`, [roleId, tenantId]);
    const userId = randomUUID();
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", status, "mfaEnabled", "mfaSecret", "updatedAt") values ($1, $2, $3, 'Smoke', 'x', $4, 'ACTIVE', true, 'JBSWY3DPEHPK3PXP', now())`, [userId, tenantId, `secrets.${userId.slice(0, 8)}@smoke.invalid`, roleId]);
    const apiKeyId = randomUUID();
    await q(`insert into "ApiKey" (id, "tenantId", name, secret, "previousSecret", "previousSecretExpiresAt") values ($1, $2, 'Smoke key', 'plain-current', 'plain-previous', now() + interval '1 day')`, [apiKeyId, tenantId]);
    const providerId = randomUUID();
    await q(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name, "secretConfig") values ($1, $2, 'EMAIL', 'SMTP', 'Smoke SMTP', $3)`, [providerId, tenantId, { username: "u", password: "p" }]);
    const emptyProviderId = randomUUID();
    await q(`insert into "CommunicationProviderConfig" (id, "tenantId", channel, "providerType", name) values ($1, $2, 'SMS', 'GENERIC_HTTP', 'Smoke empty')`, [emptyProviderId, tenantId]);
    const integrationId = randomUUID();
    await q(`insert into "ExternalIntegration" (id, "tenantId", name, "endpointUrl", "authType", "secretConfig") values ($1, $2, 'Smoke ERP', 'https://erp.smoke.invalid', 'BEARER', $3)`, [integrationId, tenantId, { bearerToken: "t0ken" }]);
    const settingId = randomUUID();
    await q(`insert into "IntegrationSetting" (id, "tenantId", type, config, "isActive") values ($1, $2, 'INBOUND_WEBHOOK', $3, true)`, [settingId, tenantId, { currentSecret: "inbound-current", previousSecret: "inbound-previous", previousSecretExpiresAt: null }]);

    const dry = await encryptPlaintextSecrets({ tenantId, dryRun: true });
    check(dry.apiKeys === 1 && dry.communicationProviders === 1 && dry.externalIntegrations === 1 && dry.inboundWebhooks === 1 && dry.totpSeeds === 1, "dry run counts one of each and skips the empty provider");
    check((await q(`select secret from "ApiKey" where id = $1`, [apiKeyId])).rows[0].secret === "plain-current", "dry run changes nothing");

    const first = await encryptPlaintextSecrets({ tenantId });
    check(JSON.stringify(first) === JSON.stringify(dry), "the real run changes what the dry run counted");

    const key = (await q(`select secret, "previousSecret" from "ApiKey" where id = $1`, [apiKeyId])).rows[0];
    check(isEncryptedSecret(key.secret) && readStoredSecret(key.secret) === "plain-current", "API key secret is encrypted and reads back");
    check(isEncryptedSecret(key.previousSecret) && readStoredSecret(key.previousSecret) === "plain-previous", "API key previous secret is encrypted and reads back");
    const provider = (await q(`select "secretConfig" from "CommunicationProviderConfig" where id = $1`, [providerId])).rows[0].secretConfig;
    check(isSealedSecretJson(provider) && openSecretJson(provider).password === "p", "provider secretConfig is sealed and opens");
    check(JSON.stringify((await q(`select "secretConfig" from "CommunicationProviderConfig" where id = $1`, [emptyProviderId])).rows[0].secretConfig) === "{}", "an empty provider secretConfig stays {}");
    const integration = (await q(`select "secretConfig" from "ExternalIntegration" where id = $1`, [integrationId])).rows[0].secretConfig;
    check(isSealedSecretJson(integration) && openSecretJson(integration).bearerToken === "t0ken", "integration secretConfig is sealed and opens");
    const inbound = (await q(`select config from "IntegrationSetting" where id = $1`, [settingId])).rows[0].config;
    check(readStoredSecret(inbound.currentSecret) === "inbound-current" && isEncryptedSecret(inbound.currentSecret), "inbound current secret is encrypted");
    check(readStoredSecret(inbound.previousSecret) === "inbound-previous" && isEncryptedSecret(inbound.previousSecret), "inbound previous secret is encrypted");
    const seed = (await q(`select "mfaSecret" from "User" where id = $1`, [userId])).rows[0].mfaSecret;
    check(isEncryptedSecret(seed) && readStoredSecret(seed) === "JBSWY3DPEHPK3PXP", "TOTP seed is encrypted and reads back");

    const second = await encryptPlaintextSecrets({ tenantId });
    check(Object.values(second).every((count) => count === 0), "running it again changes nothing");

    console.log(`secrets-at-rest-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```
- [ ] Step 2: Run `npx tsx scripts/secrets-at-rest-smoke.ts`. Expected failure: `Cannot find module '../src/lib/server/secret-backfill'`.
- [ ] Step 3: Implementation.
  1. `src/lib/server/secret-backfill.ts`:
```ts
import { queryAsSystem, executeAsSystem } from "@/lib/db/query";
import { isEncryptedSecret, isSealedSecretJson, openSecretJson, sealSecret, sealSecretJson } from "@/lib/server/secret-encryption";

// Phase A, A1-13 (SEC-10 / SEC-18): encrypts the secrets written before A1-9..A1-12. Runs on the
// system pool across every workspace (or one, with tenantId). Each update only applies if the
// row still holds the value read, so a concurrent app write is never overwritten; re-running is
// harmless. dryRun counts without writing.
export type SecretBackfillCounts = { apiKeys: number; communicationProviders: number; externalIntegrations: number; inboundWebhooks: number; totpSeeds: number };

const plain = (value: unknown) => typeof value === "string" && value !== "" && !isEncryptedSecret(value);

export async function encryptPlaintextSecrets(options: { tenantId?: string; dryRun?: boolean } = {}): Promise<SecretBackfillCounts> {
  const { tenantId, dryRun = false } = options;
  const scope = (column = '"tenantId"') => (tenantId ? ` and ${column} = $1` : "");
  const args = tenantId ? [tenantId] : [];
  const counts: SecretBackfillCounts = { apiKeys: 0, communicationProviders: 0, externalIntegrations: 0, inboundWebhooks: 0, totpSeeds: 0 };

  const apiKeys = await queryAsSystem<{ id: string; secret: string; previousSecret: string | null }>(
    `select id, secret, "previousSecret" from "ApiKey" where true${scope()}`, args);
  for (const row of apiKeys) {
    if (!plain(row.secret) && !plain(row.previousSecret)) continue;
    counts.apiKeys += 1;
    if (dryRun) continue;
    await executeAsSystem(
      `update "ApiKey" set secret = $1, "previousSecret" = $2 where id = $3 and secret = $4 and "previousSecret" is not distinct from $5`,
      [sealSecret(row.secret), row.previousSecret ? sealSecret(row.previousSecret) : null, row.id, row.secret, row.previousSecret],
    );
  }

  for (const [table, key] of [["CommunicationProviderConfig", "communicationProviders"], ["ExternalIntegration", "externalIntegrations"]] as const) {
    const rows = await queryAsSystem<{ id: string; secretConfig: unknown }>(
      `select id, "secretConfig" from "${table}" where "secretConfig" <> '{}'::jsonb${scope()}`, args);
    for (const row of rows) {
      if (isSealedSecretJson(row.secretConfig)) continue;
      const sealed = sealSecretJson(openSecretJson(row.secretConfig));
      if (!Object.keys(sealed).length) continue;
      counts[key] += 1;
      if (dryRun) continue;
      await executeAsSystem(`update "${table}" set "secretConfig" = $1 where id = $2 and "secretConfig" = $3::jsonb`, [sealed, row.id, JSON.stringify(row.secretConfig)]);
    }
  }

  const settings = await queryAsSystem<{ id: string; config: Record<string, unknown> }>(
    `select id, config from "IntegrationSetting" where type = 'INBOUND_WEBHOOK'${scope()}`, args);
  for (const row of settings) {
    const config = row.config ?? {};
    if (!plain(config.currentSecret) && !plain(config.previousSecret)) continue;
    counts.inboundWebhooks += 1;
    if (dryRun) continue;
    const next = {
      ...config,
      currentSecret: plain(config.currentSecret) ? sealSecret(String(config.currentSecret)) : config.currentSecret,
      previousSecret: plain(config.previousSecret) ? sealSecret(String(config.previousSecret)) : config.previousSecret,
    };
    await executeAsSystem(`update "IntegrationSetting" set config = $1 where id = $2 and config = $3::jsonb`, [next, row.id, JSON.stringify(config)]);
  }

  // TOTP seeds: without tenantId this includes platform admins (tenantId null).
  const users = await queryAsSystem<{ id: string; mfaSecret: string }>(
    `select id, "mfaSecret" from "User" where "mfaSecret" is not null and "mfaSecret" not like 'v1:%'${scope()}`, args);
  for (const row of users) {
    counts.totpSeeds += 1;
    if (dryRun) continue;
    await executeAsSystem(`update "User" set "mfaSecret" = $1 where id = $2 and "mfaSecret" = $3`, [sealSecret(row.mfaSecret), row.id, row.mfaSecret]);
  }

  return counts;
}
```
  Note on `$1` numbering: when `tenantId` is set, `$1` is the tenant in the `select`s only; each `update` has its own parameter list, so there is no clash.
  2. `scripts/encrypt-secrets-at-rest.ts`:
```ts
/**
 * Phase A, A1-13: encrypt every secret still stored as plain text (API key secrets, provider and
 * integration secretConfig, inbound-webhook secrets, TOTP seeds). Idempotent.
 *   npx tsx scripts/encrypt-secrets-at-rest.ts --dry-run          # counts only
 *   npx tsx scripts/encrypt-secrets-at-rest.ts                    # all workspaces
 *   npx tsx scripts/encrypt-secrets-at-rest.ts --tenant=<id>      # one workspace
 * Production (VPS): docker compose exec worker node_modules/.bin/tsx scripts/encrypt-secrets-at-rest.ts
 * Needs the same MARKETPLACE_SECRET_ENCRYPTION_KEY as the web and worker containers.
 */
```

> **Superseded by G5 (13 December 2026).** This script is now a thin alias of `scripts/secrets-rewrap.ts`
> and is a **dry run unless `--apply` is given**: `npx tsx scripts/encrypt-secrets-at-rest.ts` only counts;
> `... --apply [--tenant=<id>]` writes. Once a v2 key is in use it refuses to run unless
> `SECRET_WRITE_FORMAT=v2`, and it never turns v2 back into v1. It needs the same keyring
> (`SECRET_KEYRING_FILE`) as web and worker. See `docs/runbooks/SECRET_KEYS.md`.

```ts
import { createRequire } from "module";
import { getPool } from "../src/lib/db/pool";
import { encryptPlaintextSecrets } from "../src/lib/server/secret-backfill";

// Loads .env.local / .env the same way the smoke scripts do (inside the containers the env is already set).
createRequire(import.meta.url)("./db-utils.js");

async function main() {
  const dryRun = process.argv.includes("--dry-run");
  const tenantArg = process.argv.find((arg) => arg.startsWith("--tenant="));
  const counts = await encryptPlaintextSecrets({ dryRun, tenantId: tenantArg ? tenantArg.slice("--tenant=".length) : undefined });
  console.log(`${dryRun ? "Would encrypt" : "Encrypted"}: ${JSON.stringify(counts)}`);
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await getPool().end().catch(() => undefined); process.exit(process.exitCode ?? 0); });
```
- [ ] Step 4: Run `npx tsx scripts/secrets-at-rest-smoke.ts`. Expected: `secrets-at-rest-smoke: 12 checks passed`.
- [ ] Step 5: Verify:
  - `npx tsx scripts/encrypt-secrets-at-rest.ts --dry-run` on the local DB → prints counts; run without `--dry-run` (since G5: with `--apply`), then `--dry-run` again → all zeros.
  - Local app afterwards: an existing API key still authenticates; an existing SMTP provider still sends; an inbound webhook signed with the old secret is still accepted; a two-factor user still signs in.
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - **Production runbook (after the deploy containing A1-9..A1-12):** take the pre-deploy backup; `docker compose exec worker node_modules/.bin/tsx scripts/encrypt-secrets-at-rest.ts --dry-run`; then without `--dry-run` (since G5: with `--apply`, see `docs/runbooks/SECRET_KEYS.md`); then `--dry-run` again → all zeros. Customers notice nothing.

---

### Task A1-14: One registry for browser in-memory caches — keyed by workspace + person, cleared on every identity change  (fixes: FE-1)
**Why:** Module-level caches live for the whole JavaScript lifetime of the tab. Sign-out (`auth-provider.tsx:85-90`), sign-in (`login()` + `router.push`) and starting/ending impersonation are client navigations, so the next person in the same tab (shared counselling-centre PCs) or a platform admin switching tenants sees the previous workspace's users, teams, custom fields, forms and report annotations. The `generation` re-key (`auth-provider.tsx:70-83`) remounts React state but not module state. Fix: a tiny registry holds the current identity scope; every cache keys its entries by that scope (correct even during the render in which the identity changes) and registers a reset that `AuthProvider` calls on sign-out and on every identity change.
**Caches covered (verified by `/usr/bin/grep` for module-level `let`/`new Map` in client code):**
- `src/lib/views-metadata-cache.ts:8-9` (users, teams, roles, custom fields…; 5-min TTL, unscoped keys)
- `src/components/forms/contextual-forms-panel.tsx:66-97` (contextual forms by placement, no TTL)
- `src/components/dashboard/widget-library.tsx:154-166` (`sharedAnnotations`, report annotations, 1-min reuse)
- `src/lib/personalization-cache.ts:13` (`latest` + unscoped localStorage key `unnatify.personalization`: pinned modules, landing page)
- Lead statuses (`src/hooks/use-lead-statuses.ts`) are A1-15. `src/lib/date-format.ts` (display settings) and `src/lib/client-error-reporting.ts` hold no workspace data and are left alone; `src/lib/storage.ts` is already per-person (round-2 N3).

**Files:**
- Create `src/lib/session-cache-registry.ts`
- Create `src/lib/available-forms-cache.ts` (loader moved out of the component so it is testable in the node test environment)
- Modify `src/lib/views-metadata-cache.ts` (whole file, 41 lines)
- Modify `src/components/forms/contextual-forms-panel.tsx:66-97` (delete the maps and `loadAvailableForms`, import the new module) and the import block at `:3-30`
- Modify `src/components/dashboard/widget-library.tsx:152-166`
- Modify `src/lib/personalization-cache.ts:1-25`
- Modify `src/providers/auth-provider.tsx:9`, `:26-28`, `:70-90`
- Test: create `tests/session-cache-registry.test.ts`

**Interfaces (`@/lib/session-cache-registry`):**
- `sessionCacheScope(): string` — `"<tenantId|platform>:<userId>[:imp]"` or `"signed-out"`.
- `setSessionCacheScope(identity: { tenantId?: string | null; userId?: string | null; impersonating?: boolean }): boolean` — sets the scope during render, returns whether it changed; no side effects besides that.
- `registerSessionCache(reset: () => void): () => void` — returns an unregister function.
- `resetSessionCaches(): void` — calls every registered reset; one failing reset doesn't stop the others.
- `@/lib/available-forms-cache`: `loadAvailableForms(placement: string): Promise<any[]>` (scoped, 5-minute TTL — also fixes "a form published this session never appears until reload"), `invalidateAvailableForms(): void`.
- `@/lib/views-metadata-cache`: `fetchCached`/`invalidateViewsMetadataCache` keep their signatures; keys are scoped internally.

- [ ] Step 1: Write the failing test — `tests/session-cache-registry.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-14 (FE-1): in-memory caches never show one person's or workspace's data to the next
// person in the same browser tab.
const apiMocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", () => apiMocks);

import { registerSessionCache, resetSessionCaches, sessionCacheScope, setSessionCacheScope } from "@/lib/session-cache-registry";
import { fetchCached, invalidateViewsMetadataCache } from "@/lib/views-metadata-cache";
import { loadAvailableForms } from "@/lib/available-forms-cache";

const asUser = (tenantId: string, userId: string, impersonating = false) => setSessionCacheScope({ tenantId, userId, impersonating });

beforeEach(() => {
  setSessionCacheScope({});
  resetSessionCaches();
  apiMocks.apiFetch.mockReset();
});

describe("registry", () => {
  it("builds a scope from workspace, person and impersonation", () => {
    expect(sessionCacheScope()).toBe("signed-out");
    expect(asUser("t-1", "u-1")).toBe(true);
    expect(sessionCacheScope()).toBe("t-1:u-1");
    expect(asUser("t-1", "u-1")).toBe(false);
    asUser("t-1", "u-1", true);
    expect(sessionCacheScope()).toBe("t-1:u-1:imp");
    setSessionCacheScope({ tenantId: null, userId: "pa-1" });
    expect(sessionCacheScope()).toBe("platform:pa-1");
  });

  it("reset calls every registered cache, even after one throws", () => {
    const first = vi.fn(() => { throw new Error("boom"); });
    const second = vi.fn();
    const unregisterFirst = registerSessionCache(first);
    const unregisterSecond = registerSessionCache(second);
    resetSessionCaches();
    expect(first).toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
    unregisterFirst();
    unregisterSecond();
  });
});

describe("views metadata cache", () => {
  it("never serves workspace A's users to workspace B", async () => {
    asUser("t-a", "u-a");
    const loaderA = vi.fn(async () => ["Asha (A)"]);
    expect(await fetchCached("users", loaderA)).toEqual(["Asha (A)"]);
    asUser("t-b", "u-b");
    const loaderB = vi.fn(async () => ["Bala (B)"]);
    expect(await fetchCached("users", loaderB)).toEqual(["Bala (B)"]);
    expect(loaderB).toHaveBeenCalledTimes(1);
  });

  it("is emptied by a reset and by invalidate", async () => {
    asUser("t-a", "u-a");
    const loader = vi.fn(async () => ["x"]);
    await fetchCached("teams", loader);
    await fetchCached("teams", loader);
    expect(loader).toHaveBeenCalledTimes(1);
    resetSessionCaches();
    await fetchCached("teams", loader);
    expect(loader).toHaveBeenCalledTimes(2);
    invalidateViewsMetadataCache("teams");
    await fetchCached("teams", loader);
    expect(loader).toHaveBeenCalledTimes(3);
  });
});

describe("contextual forms cache", () => {
  it("loads again for a different person, and after a reset", async () => {
    apiMocks.apiFetch.mockResolvedValueOnce([{ id: "form-a" }]).mockResolvedValueOnce([{ id: "form-b" }]).mockResolvedValueOnce([{ id: "form-b2" }]);
    asUser("t-a", "u-a");
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-a" }]);
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-a" }]);
    asUser("t-b", "u-b");
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-b" }]);
    resetSessionCaches();
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-b2" }]);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(3);
    expect(apiMocks.apiFetch).toHaveBeenCalledWith("/forms/available?placement=LEAD_DETAIL");
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/session-cache-registry.test.ts`. Expected failure: `Failed to resolve import "@/lib/session-cache-registry"`.
- [ ] Step 3: Implementation.
  1. `src/lib/session-cache-registry.ts`:
```ts
// Phase A, A1-14 (FE-1): browser in-memory caches outlive sign-out, sign-in and impersonation
// (those are client navigations). Every cache keys its entries by sessionCacheScope() -- right
// even during the render in which the identity changes -- and registers a reset, which
// AuthProvider calls on sign-out and on every identity change so nothing lingers in memory.
let scope = "signed-out";
const resets = new Set<() => void>();

export function sessionCacheScope(): string {
  return scope;
}

// Called while AuthProvider renders: only records the identity, never notifies anyone.
export function setSessionCacheScope(identity: { tenantId?: string | null; userId?: string | null; impersonating?: boolean }): boolean {
  const next = identity.userId ? `${identity.tenantId || "platform"}:${identity.userId}${identity.impersonating ? ":imp" : ""}` : "signed-out";
  if (next === scope) return false;
  scope = next;
  return true;
}

export function registerSessionCache(reset: () => void): () => void {
  resets.add(reset);
  return () => {
    resets.delete(reset);
  };
}

export function resetSessionCaches(): void {
  for (const reset of resets) {
    try {
      reset();
    } catch {
      // One broken cache must not keep the others from clearing.
    }
  }
}
```
  2. `src/lib/views-metadata-cache.ts` (whole file):
```ts
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// Shared in-memory cache for the reference/metadata lookups the Views page and its Smart View
// builder fetch repeatedly (users, teams, sales groups, roles, activity/opportunity types…).
// Keys are scoped to the signed-in workspace + person (A1-14 / FE-1), and the whole cache is
// cleared on sign-out, sign-in and impersonation.
const TTL_MS = 5 * 60 * 1000;

const cache = new Map<string, { data: unknown; expiresAt: number }>();
const inFlight = new Map<string, Promise<unknown>>();

registerSessionCache(() => {
  cache.clear();
  inFlight.clear();
});

const scoped = (key: string) => `${sessionCacheScope()}|${key}`;

export async function fetchCached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const scopedKey = scoped(key);
  const cached = cache.get(scopedKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data as T;

  const pending = inFlight.get(scopedKey);
  if (pending) return pending as Promise<T>;

  const promise = loader()
    .then((data) => {
      cache.set(scopedKey, { data, expiresAt: Date.now() + TTL_MS });
      inFlight.delete(scopedKey);
      return data;
    })
    .catch((error) => {
      inFlight.delete(scopedKey);
      throw error;
    });
  inFlight.set(scopedKey, promise);
  return promise;
}

export function invalidateViewsMetadataCache(key?: string) {
  if (key) {
    cache.delete(scoped(key));
    inFlight.delete(scoped(key));
  } else {
    cache.clear();
    inFlight.clear();
  }
}
```
  3. `src/lib/available-forms-cache.ts`:
```ts
import { apiFetch } from "@/lib/api";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";

// Contextual forms offered on record pages, by placement (moved out of
// components/forms/contextual-forms-panel.tsx). Scoped to the signed-in workspace + person and
// cleared on identity change (A1-14 / FE-1); a 5-minute TTL lets a form published during the
// session appear without a full reload.
const TTL_MS = 5 * 60 * 1000;
const formsCache = new Map<string, { forms: any[]; expiresAt: number }>();
const formsRequests = new Map<string, Promise<any[]>>();

export function invalidateAvailableForms() {
  formsCache.clear();
  formsRequests.clear();
}

registerSessionCache(invalidateAvailableForms);

export function loadAvailableForms(placement: string): Promise<any[]> {
  const key = `${sessionCacheScope()}|${placement}`;
  const cached = formsCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.forms);

  const pending = formsRequests.get(key);
  if (pending) return pending;

  const request = apiFetch(`/forms/available?placement=${encodeURIComponent(placement)}`)
    .then((data: any) => {
      const forms = Array.isArray(data) ? data : [];
      formsCache.set(key, { forms, expiresAt: Date.now() + TTL_MS });
      return forms;
    })
    .finally(() => {
      formsRequests.delete(key);
    });
  formsRequests.set(key, request);
  return request;
}
```
  4. `src/components/forms/contextual-forms-panel.tsx`: delete lines 66-67 (`formsCache`, `formsRequests`) and the `loadAvailableForms` function (lines 79-97); add `import { loadAvailableForms } from "@/lib/available-forms-cache";`. The call at line 111 is unchanged. If `apiFetch` is still used elsewhere in the file (the save path), keep its import.
  5. `src/components/dashboard/widget-library.tsx:152-166`:
```tsx
// Every TREND widget on a dashboard used to fetch the annotations separately; they now share
// one request, reused for a minute (round-2 plan P9) -- and only within the same workspace and
// person (A1-14 / FE-1).
let sharedAnnotations: { scope: string; at: number; promise: Promise<any[]> } | null = null;
registerSessionCache(() => { sharedAnnotations = null; });
function loadSharedAnnotations(): Promise<any[]> {
    const scope = sessionCacheScope();
    if (!sharedAnnotations || sharedAnnotations.scope !== scope || Date.now() - sharedAnnotations.at > 60_000) {
        sharedAnnotations = {
            scope,
            at: Date.now(),
            promise: apiFetch<any[]>('/reports/annotations').then((result) => (Array.isArray(result) ? result : [])).catch(() => {
                sharedAnnotations = null;
                return [];
            }),
        };
    }
    return sharedAnnotations.promise;
}
```
  with `import { registerSessionCache, sessionCacheScope } from '@/lib/session-cache-registry';` (this file uses single quotes).
  6. `src/lib/personalization-cache.ts`: change the storage import to `import { storageGet, storageRemove, storageSet } from "@/lib/storage";`, add `import { registerSessionCache } from "@/lib/session-cache-registry";`, and after `let latest…`:
```ts
// A1-14 (FE-1): the next person in this tab must not inherit these (pinned modules, landing page).
// GeneralSettingsProvider saves the new person's copy after sign-in.
registerSessionCache(() => {
    latest = null;
    if (typeof window === "undefined") return;
    storageRemove(CACHE_KEY);
    window.dispatchEvent(new Event(CHANGE_EVENT));
});
```
  7. `src/providers/auth-provider.tsx`:
```diff
 import { clearUserScopedStorageOnSignOut, removeLegacySharedStorage, setStorageUserScope } from '@/lib/storage';
+import { resetSessionCaches, setSessionCacheScope } from '@/lib/session-cache-registry';
@@
     setStorageUserScope(user?.tenantId, user?.id);
+    // A1-14 (FE-1): in-memory caches key their entries by this scope from this render on.
+    setSessionCacheScope({ tenantId: user?.tenantId, userId: user?.id, impersonating: !!user?.isImpersonating });
@@
         if (settledIdentity.current !== identity) {
             settledIdentity.current = identity;
+            resetSessionCaches();
             setGeneration((current) => current + 1);
         }
@@
     const logout = () => {
         clearUserScopedStorageOnSignOut();
+        resetSessionCaches();
         fetch(`${API_URL}/auth/logout`, { method: 'POST' }).catch(() => undefined);
```
  (`user.id` is optional in the `User` type; `sub` is a legacy fallback no longer set by `/api/auth/me`, so `user?.id` is right.)
- [ ] Step 4: Run `npx vitest run tests/session-cache-registry.test.ts`. Expected: 5 pass.
- [ ] Step 5: Verify:
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - `/usr/bin/grep -rnE "^(export )?(let|const) [a-zA-Z_]+(<[^>]*>)? *= *new Map|^let " src/components src/hooks src/lib src/providers src/app | /usr/bin/grep -v "src/lib/server\|src/lib/repositories\|src/lib/db\|src/app/api"` → every hit is either scoped/registered (the files above, `use-lead-statuses.ts` after A1-15) or one of the documented exceptions (`storage.ts`, `date-format.ts`, `client-error-reporting.ts`).
  - Manual, one browser tab, local app: sign in as workspace A admin, open Views › New smart view (owner picker loads A's users) and a lead (Forms menu); sign out; sign in as workspace B → the owner picker shows only B's users and the Forms menu B's forms, with no reload. As platform admin, impersonate a user in A, exit, impersonate a user in B → B's metadata only.

---

### Task A1-15: Lead statuses: scoped to the signed-in identity, failures surfaced and retried  (fixes: FE-22, FE-1 — lead-status part)
**Why:** `use-lead-statuses.ts:27-43` keeps one module-level snapshot for the tab's lifetime: the next person (or an impersonated tenant) sees the previous workspace's status labels, and a failed load silently falls back to five hard-coded statuses marked "loaded" forever, so a workspace with custom statuses shows wrong labels until a reload. The store moves to a plain module (testable in node), its snapshot belongs to one identity scope (A1-14), a late response for an old identity is dropped, and an error is exposed and retried on the next mount.
**Files:**
- Create `src/lib/lead-statuses-store.ts`
- Modify `src/hooks/use-lead-statuses.ts` (whole file, 71 lines) — keeps its exports `LeadStatus`, `leadStatusKey`, `useLeadStatuses` (4 importers, unchanged)
- Test: create `tests/lead-statuses-store.test.ts`

**Interfaces (`@/lib/lead-statuses-store`):**
- `type LeadStatusesSnapshot = { scope: string; statuses: LeadStatus[]; loaded: boolean; error: boolean }`
- `getLeadStatusesSnapshot(): LeadStatusesSnapshot` — the current scope's snapshot (a fresh, not-loaded one after an identity change; the same object until it changes, as `useSyncExternalStore` requires).
- `loadLeadStatuses(force?: boolean): Promise<void>`; `subscribeLeadStatuses(listener: () => void): () => void`; `LEAD_STATUS_FALLBACK: LeadStatus[]`.
- `useLeadStatuses()` additionally returns `error: boolean`.

- [ ] Step 1: Write the failing test — `tests/lead-statuses-store.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-15 (FE-22 / FE-1): lead statuses belong to one workspace + person; a failure is
// visible and retried instead of silently showing the five built-in statuses forever.
const apiMocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", () => apiMocks);

import { getLeadStatusesSnapshot, loadLeadStatuses } from "@/lib/lead-statuses-store";
import { resetSessionCaches, setSessionCacheScope } from "@/lib/session-cache-registry";

const status = (key: string, label: string) => ({ id: key, key, label, tone: "info", category: "OPEN", order: 10, isActive: true });

beforeEach(() => {
  apiMocks.apiFetch.mockReset();
  setSessionCacheScope({});
  resetSessionCaches();
});

describe("lead statuses store", () => {
  it("a new identity starts from an unloaded snapshot, not the previous workspace's statuses", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    apiMocks.apiFetch.mockResolvedValueOnce([status("ENQUIRY", "Enquiry (A)")]);
    await loadLeadStatuses();
    expect(getLeadStatusesSnapshot().statuses[0].label).toBe("Enquiry (A)");

    setSessionCacheScope({ tenantId: "t-b", userId: "u-b" });
    const fresh = getLeadStatusesSnapshot();
    expect(fresh.loaded).toBe(false);
    expect(fresh.statuses.some((row) => row.label === "Enquiry (A)")).toBe(false);
    expect(getLeadStatusesSnapshot()).toBe(fresh); // stable object for useSyncExternalStore
  });

  it("drops a late response that belongs to the previous identity", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    let resolveA: (rows: unknown) => void = () => undefined;
    apiMocks.apiFetch.mockReturnValueOnce(new Promise((resolve) => { resolveA = resolve; }));
    const pending = loadLeadStatuses();
    setSessionCacheScope({ tenantId: "t-b", userId: "u-b" });
    resolveA([status("ENQUIRY", "Enquiry (A)")]);
    await pending;
    expect(getLeadStatusesSnapshot().statuses.some((row) => row.label === "Enquiry (A)")).toBe(false);
  });

  it("a failed load is reported, and loading again retries", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    apiMocks.apiFetch.mockRejectedValueOnce(new Error("offline"));
    await loadLeadStatuses();
    expect(getLeadStatusesSnapshot()).toMatchObject({ loaded: true, error: true });
    apiMocks.apiFetch.mockResolvedValueOnce([status("ENQUIRY", "Enquiry")]);
    await loadLeadStatuses();
    expect(getLeadStatusesSnapshot()).toMatchObject({ loaded: true, error: false });
    expect(getLeadStatusesSnapshot().statuses[0].label).toBe("Enquiry");
  });

  it("sign-out clears the snapshot even within the same scope string", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    apiMocks.apiFetch.mockResolvedValueOnce([status("ENQUIRY", "Enquiry")]);
    await loadLeadStatuses();
    resetSessionCaches();
    expect(getLeadStatusesSnapshot().loaded).toBe(false);
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/lead-statuses-store.test.ts`. Expected failure: `Failed to resolve import "@/lib/lead-statuses-store"`.
- [ ] Step 3: Implementation.
  1. `src/lib/lead-statuses-store.ts`:
```ts
import { apiFetch } from "@/lib/api";
import { registerSessionCache, sessionCacheScope } from "@/lib/session-cache-registry";
import type { StatusTone } from "@/lib/display/status";

// The workspace's lead statuses (UI/UX plan decision 6), shared by every status picker, badge and
// filter. A1-15 (FE-22 / FE-1): the snapshot belongs to one workspace + person; a response that
// arrives after the identity changed is dropped; a failure is reported (error: true) and the
// next load retries instead of keeping the built-in fallback for the rest of the session.
export type LeadStatus = {
    id: string;
    key: string;
    label: string;
    tone: StatusTone;
    category: "OPEN" | "CONVERTED" | "LOST";
    order: number;
    isActive: boolean;
};

export type LeadStatusesSnapshot = { scope: string; statuses: LeadStatus[]; loaded: boolean; error: boolean };

export const LEAD_STATUS_FALLBACK: LeadStatus[] = [
    { id: "NEW", key: "NEW", label: "New", tone: "info", category: "OPEN", order: 10, isActive: true },
    { id: "CONTACTED", key: "CONTACTED", label: "Contacted", tone: "info", category: "OPEN", order: 20, isActive: true },
    { id: "QUALIFIED", key: "QUALIFIED", label: "Qualified", tone: "accent", category: "OPEN", order: 30, isActive: true },
    { id: "CONVERTED", key: "CONVERTED", label: "Converted", tone: "success", category: "CONVERTED", order: 40, isActive: true },
    { id: "LOST", key: "LOST", label: "Lost", tone: "danger", category: "LOST", order: 50, isActive: true },
];

const empty = (scope: string): LeadStatusesSnapshot => ({ scope, statuses: LEAD_STATUS_FALLBACK, loaded: false, error: false });

let snapshot: LeadStatusesSnapshot = empty("signed-out");
let inflight: { scope: string; promise: Promise<void> } | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

registerSessionCache(() => {
    snapshot = empty(sessionCacheScope());
    inflight = null;
    emit();
});

// Idempotent: returns the same object until the scope or the data changes.
export function getLeadStatusesSnapshot(): LeadStatusesSnapshot {
    const scope = sessionCacheScope();
    if (snapshot.scope !== scope) {
        snapshot = empty(scope);
        inflight = null;
    }
    return snapshot;
}

export function subscribeLeadStatuses(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function loadLeadStatuses(force = false): Promise<void> {
    const scope = getLeadStatusesSnapshot().scope;
    if (inflight && inflight.scope === scope && !force) return inflight.promise;
    const promise = apiFetch<LeadStatus[]>("/lead-statuses")
        .then((rows) => {
            if (sessionCacheScope() !== scope) return;
            snapshot = { scope, statuses: Array.isArray(rows) && rows.length ? rows : LEAD_STATUS_FALLBACK, loaded: true, error: false };
        })
        .catch(() => {
            if (sessionCacheScope() !== scope) return;
            snapshot = { ...getLeadStatusesSnapshot(), loaded: true, error: true };
        })
        .finally(() => {
            if (inflight?.promise === promise) inflight = null;
            emit();
        });
    inflight = { scope, promise };
    return promise;
}
```
  2. `src/hooks/use-lead-statuses.ts` (whole file):
```ts
"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";
import { humanizeEnum, type StatusDisplay } from "@/lib/display/status";
import { getLeadStatusesSnapshot, LEAD_STATUS_FALLBACK, loadLeadStatuses, subscribeLeadStatuses, type LeadStatus } from "@/lib/lead-statuses-store";

export type { LeadStatus };

export function leadStatusKey(value: unknown) {
    return String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);
}

// The workspace's lead statuses (see lib/lead-statuses-store.ts). `refresh()` after editing them
// in Settings. `error` is true when the last load failed; the built-in statuses are shown meanwhile
// and the next page that uses this hook tries again.
// Server render: never loaded (a stable object, as useSyncExternalStore requires).
const SERVER_SNAPSHOT = { scope: "server", statuses: LEAD_STATUS_FALLBACK, loaded: false, error: false };

export function useLeadStatuses() {
    const state = useSyncExternalStore(subscribeLeadStatuses, getLeadStatusesSnapshot, () => SERVER_SNAPSHOT);
    useEffect(() => {
        if (!state.loaded || state.error) void loadLeadStatuses();
        // Retry once per mount after a failure; not on every render.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [state.scope]);

    const display = useCallback((value: unknown): StatusDisplay & { category: LeadStatus["category"] } => {
        const key = leadStatusKey(value);
        const match = state.statuses.find((status) => status.key === key);
        if (match) return { label: match.label, tone: match.tone, category: match.category };
        return { label: humanizeEnum(value) || "—", tone: "neutral", category: "OPEN" };
    }, [state.statuses]);

    return {
        statuses: state.statuses,
        active: state.statuses.filter((status) => status.isActive),
        loaded: state.loaded,
        error: state.error,
        display,
        refresh: () => loadLeadStatuses(true),
    };
}
```
- [ ] Step 4: Run `npx vitest run tests/lead-statuses-store.test.ts tests/session-cache-registry.test.ts`. Expected: all pass.
- [ ] Step 5: Verify:
  - `npx tsc --noEmit -p .` → clean (the 4 importers of `@/hooks/use-lead-statuses` compile unchanged); `npm run lint:crm` → clean (if the project's ESLint config doesn't know `react-hooks/exhaustive-deps`, drop that disable comment).
  - `npx tsx scripts/lead-statuses-smoke.ts` → still passes (server side untouched).
  - Manual: workspace A with a custom status "Enquiry"; sign out; sign in to workspace B in the same tab → lead lists show B's statuses, never "Enquiry". With the API stopped, open the leads page → built-in labels show, and after restarting the API, navigating to another leads page shows the real statuses without a reload.

---

### Task A1-16: Workspace sign-in IP allowlist  (fixes: SEC-12 — IP part, ADM-6)
> **Added after owner decision 7** ("build a real allowlist in phase A"). Effort: **M, about 2–3 developer-days.** Do it after A1-6 (both edit the end of `resolveUserFromPayload` and A1-6's test file) and after A1-7 (which removes the old dead switch and keeps the IP columns out of the generic patch).

**Why:** "Enforce IP Restrictions", `allowedIpRanges` and `blockedIpRanges` have been stored columns on `"SecurityPolicy"` since the base schema, and nothing has ever read them (A1-7). University and enterprise buyers ask for "staff can only use the CRM from our campus network / VPN". This task makes it real: a workspace admin lists approved networks, and from then on sign-in **and every signed-in request** from anywhere else is refused with a clear message.

**Owner-approved behaviour (decision 7 defaults):**
- When a workspace turns restrictions on, sign-in (password step, two-factor step, expired-password step) and every authenticated request (API routes, pages, the notifications stream) from an IP **outside `allowedIpRanges`, or inside `blockedIpRanges`**, is refused with: *"Your workspace only allows sign-in from approved networks. …"*. Blocked ranges win over approved ones. With only a blocked list, everything except those ranges is allowed. An address that can't be read is refused.
- IPv4 and IPv6, single addresses or CIDR ranges (`203.0.113.0/24`, `203.0.113.7`, `2001:db8::/32`); IPv4-mapped IPv6 (`::ffff:203.0.113.7`) is matched as IPv4. Matching uses Node's built-in `net.BlockList` (no new dependency). The API-key allowlist in `api-keys-postgres.ts:233-236` is an exact string match with no CIDR support, so there is nothing to reuse there.
- Saving is validated: invalid entries are refused by name, at most 100 entries per list, "on" needs at least one range, and **a workspace admin can't save a policy that would refuse their own current address** (the page shows their IP and an "Add my current IP address" button). Turning restrictions off is always allowed.
- **Platform admins and impersonation sessions are exempt** (break-glass): that is how a locked-out workspace is helped. The platform-admin Security policies page gets a "Sign-in networks" card with "Turn off restrictions".
- **API keys keep their own per-key allowlist, unchanged** (the v1 API never goes through session sign-in). **SCIM is unaffected** (its own key auth). Background jobs are unaffected (no session).
- **Partner users are subject to it**, like everyone else in the workspace (Decision 4 below asks the owner to confirm).
- A refused request writes an audit entry (`NETWORK_NOT_ALLOWED`), **at most one per person and address every 10 minutes per server process**, so a browser polling from the wrong network can't flood the log. A refused sign-in writes the existing `LOGIN_FAILED` entry with stage `network_not_allowed` (already bounded by the login rate limits).
- The workspace's network policy is **cached per process for 60 seconds**, so the per-request check costs no database read most of the time. A save clears the cache in the process that saved it at once; other processes pick it up within 60 seconds.
- Only the **workspace's own** policy row counts. The global default row's IP fields are ignored: one allowlist for every workspace makes no sense.

**Files:**
- Create `migrations/0152_ip_allowlist_reset.sql` (switch any stored "on" off; see Step 3.1 for why)
- Create `src/lib/server/client-ip.ts` (one reader of the client address); modify `src/lib/server/rate-limit.ts:143-150` (`clientIpFromRequest` uses it)
- Create `src/lib/sign-in-network-message.ts` (the user-facing message; safe to import in the browser)
- Create `src/lib/server/network-not-allowed-error.ts`
- Create `src/lib/server/workspace-networks.ts` (range parsing, the rule, the 60 s cache, refusal audit, validation, save)
- Modify `src/lib/server/auth.ts:1-8` (imports), `:132-190` (`resolveUserFromPayload`, `getUserFromToken`, `getCurrentUser`), `:199-200` (`requireCurrentUserResolved`), `:222-233` (`IMPERSONATION_READ_ONLY_PREFIXES`)
- Modify `src/app/api/auth/login/route.ts:7` (import) and insert after `:199-202` (the deactivated-account check, before two-factor at `:210`)
- Modify `src/app/api/auth/mfa/verify/route.ts:6` (import), `:41-43` (insert after), `:57` (move `ip` up)
- Modify `src/app/api/auth/change-expired-password/route.ts:6-7` (imports), `:32-34` (insert after), `:43` (move `ip` up)
- Modify `src/lib/server/http.ts:7` (import) and `:202-204` (`serverError` mapping)
- Modify `src/lib/api.ts:87-91` (401 redirect says why) and `src/app/login/page.tsx:37-39` (show the message)
- Create `src/app/api/settings/security/networks/route.ts` (workspace admins: GET/PUT)
- Create `src/app/api/platform-admin/security/policy/[tenantId]/networks/route.ts` (platform admins: GET/PUT, the recovery path)
- Create `src/app/dashboard/settings/security/networks/page.tsx`; modify `src/lib/settings-pages.ts:2-6` (icon import) and `:54-58` (menu entry)
- Modify `src/app/platform-admin/security-policies/page.tsx:7` (icons), `:8-9` (imports), `:150-156` (state above the early return), and add a card where A1-7 removed "Audit & Compliance" (after the Multi-Factor Authentication card, originally `:379`)
- Modify `tests/setup.ts:21-23` (`next/headers` mock gains `headers`), `tests/user-role-admin-authorization.test.ts:23-25` and `tests/platform-admin-mfa.test.ts` (A1-6) — one `vi.mock` line each
- Test: create `tests/workspace-networks.test.ts`; real database: create `scripts/ip-allowlist-smoke.ts`
- Read for context: `src/lib/server/security-policy.ts:43-81` (columns, defaults), `:105-121` (`getOrCreateSecurityPolicy` inserts **column defaults**), `:170-184` (`getEffectiveSecurityPolicy`: a workspace row replaces the global row for **every** setting — so a new workspace row must copy today's effective values, see `saveWorkspaceNetworkPolicy`); `db-bootstrap/base-schema.sql:1968-1992` (`allowedIpRanges`/`blockedIpRanges` are nullable `jsonb`, `enforceIpRestrictions boolean not null default false`), `:4211` (unique index on `"tenantId"`, used by `on conflict`); `src/lib/server/sessions.ts:114-129` (`validateSession` already reads the policy per request; this task adds no uncached read); `src/lib/repositories/auth-admin-postgres.ts:261-350` (`getCurrentUserById` returns the stored `isPlatformAdmin`, `isPartner`, `tenantId`); `src/app/api/platform-admin/security/policy/[tenantId]/route.ts:6-19` (the generic PATCH, unchanged); `src/lib/server/http.ts:40-44` (`userMessage`: `code: "USER_MESSAGE"` makes `apiFetch` show the text as is, `src/lib/api.ts:126`); `docs/product-readiness-audit/01-security.md:53` (S20: the first `X-Forwarded-For` entry is trusted, safe only because Caddy is the sole ingress); `scripts/session-revocation-smoke.ts` (smoke pattern).

**Interfaces:**
- `src/lib/server/workspace-networks.ts`:
  - `normalizeIp(raw: string | null | undefined): string | null` and `parseCidr(input: unknown): { network; prefix; family: "ipv4" | "ipv6"; text } | null` (`text` is the canonical `addr/prefix`).
  - `networkDecision(policy: { enforce: boolean; allowed: string[]; blocked: string[] }, ip): { allowed: true } | { allowed: false; reason: "NOT_ALLOWED" | "BLOCKED" | "UNKNOWN_IP" }` (pure).
  - `getWorkspaceNetworkPolicy(tenantId)` (60 s cache), `forgetWorkspaceNetworkPolicy(tenantId)`, `isNetworkAllowedForWorkspace(tenantId, ip): Promise<boolean>` (sign-in routes), `assertWorkspaceNetworkAllowed({ id, tenantId }, ip)` (per request; throws `NetworkNotAllowedError`, writes the throttled audit row), `resetNetworkRefusalAuditForTests()`.
  - `validateNetworkPolicyInput(raw, { savingIp, protectSaver }): { enforceIpRestrictions; allowedIpRanges; blockedIpRanges }` — throws `NetworkPolicyValidationError` (`errors: string[]`).
  - `readWorkspaceNetworkPolicy(tenantId)`, `saveWorkspaceNetworkPolicy(tenantId, input): { before, after }`.
- `getUserFromToken(token, clientIp: string | null = null)` gains the optional client address (no address → a restricted workspace refuses). `getCurrentUser(request?)` and `getUserFromToken` return `null` when the network is refused ("signed out"); `requireCurrentUser` throws `NetworkNotAllowedError`, which `serverError` turns into **401** `{ code: "USER_MESSAGE", message }` with header `X-Auth-Reason: network`. `apiFetch` then sends the browser to `/login?network=blocked`, which shows the message.
- HTTP: `GET/PUT /api/settings/security/networks` (workspace admin; read-only while impersonating) → `{ id, enforceIpRestrictions, allowedIpRanges, blockedIpRanges, currentIp, maxRanges }`. `GET/PUT /api/platform-admin/security/policy/{tenantId}/networks` (platform admin; no own-address check; `global` refused).
- Audit actions: `NETWORK_NOT_ALLOWED` (entity `AUTH`, diff `{ ip, reason, stage }`), `SECURITY_POLICY_NETWORKS_UPDATED` (entity `SECURITY_POLICY`, before/after lists).
- Migration 0152 (data only, no schema change).

**What existing installs notice:** nothing until a workspace admin turns it on. Settings › Security & compliance gains "Sign-in networks"; the platform Security policies page shows a "Sign-in networks" card for each workspace policy.

- [ ] Step 1: Write the failing test — `tests/workspace-networks.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

// Phase A, A1-16 (SEC-12 IP part, ADM-6): a workspace can limit sign-in, and every signed-in
// request, to approved networks.
const fixtures = vi.hoisted(() => ({ getUser: vi.fn(), validate: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: fixtures.getUser }));
vi.mock("@/lib/server/rate-limit", () => ({ assertGeneralRateLimit: vi.fn(), RateLimitExceededError: class extends Error {} }));
vi.mock("@/lib/server/sessions", () => ({ validateSession: fixtures.validate, touchSessionIfStale: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/db/query", () => ({
  query: vi.fn().mockResolvedValue([]), queryOne: fixtures.queryOne, execute: fixtures.execute,
  queryAsSystem: vi.fn().mockResolvedValue([]), queryOneAsSystem: fixtures.queryOne, executeAsSystem: fixtures.execute,
  jsonbParam: (value: unknown) => JSON.stringify(value ?? null),
}));

import { getUserFromToken, requireCurrentUser, signAuthToken } from "@/lib/server/auth";
import { serverError } from "@/lib/server/http";
import { NetworkNotAllowedError } from "@/lib/server/network-not-allowed-error";
import {
  forgetWorkspaceNetworkPolicy, networkDecision, NetworkPolicyValidationError, parseCidr,
  resetNetworkRefusalAuditForTests, validateNetworkPolicyInput,
} from "@/lib/server/workspace-networks";
import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";

const OFFICE = { enforce: true, allowed: ["203.0.113.0/24", "2001:db8:abcd::/48"], blocked: ["203.0.113.66/32"] };
const OFFICE_ROW = { enforceIpRestrictions: true, allowedIpRanges: OFFICE.allowed, blockedIpRanges: OFFICE.blocked };

const member = (overrides: Record<string, unknown> = {}) => ({
  id: "u-1", email: "rep@example.invalid", tenantId: "t-1", isPartner: false, isTenantAdmin: false,
  isPlatformAdmin: false, platformAdminId: null, tenantStatus: "ACTIVE", status: "ACTIVE", deletedAt: null, mfaEnabled: true,
  role: { permissions: { recordAccess: "OWN", modules: {} } }, ...overrides,
});
const token = (extra: Record<string, unknown> = {}) =>
  signAuthToken({ sub: "u-1", email: "rep@example.invalid", tenantId: "t-1", sid: "session-1", ...extra });
// Caddy puts the client first in X-Forwarded-For; the second entry is an internal hop.
const requestFrom = async (ip: string, extra: Record<string, unknown> = {}) =>
  new Request("http://localhost/api/auth/me", { headers: { Authorization: `Bearer ${await token(extra)}`, "x-forwarded-for": `${ip}, 172.18.0.5` } });
const policyReads = () => fixtures.queryOne.mock.calls.filter(([sql]) => String(sql).includes('"SecurityPolicy"')).length;
const refusalAudits = () => fixtures.execute.mock.calls.filter(([sql]) => String(sql).includes("NETWORK_NOT_ALLOWED")).length;
const errorsOf = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    if (error instanceof NetworkPolicyValidationError) return error.errors.join(" ");
    throw error;
  }
  return "";
};

beforeEach(() => {
  vi.clearAllMocks();
  forgetWorkspaceNetworkPolicy("t-1");
  resetNetworkRefusalAuditForTests();
  fixtures.validate.mockResolvedValue({ valid: true, row: { lastActiveAt: new Date().toISOString() } });
  fixtures.getUser.mockResolvedValue(member());
  fixtures.queryOne.mockImplementation(async (sql: string) => (sql.includes('"SecurityPolicy"') ? OFFICE_ROW : null));
  fixtures.execute.mockResolvedValue(undefined);
});

describe("address ranges", () => {
  it("reads IPv4 and IPv6 ranges and single addresses", () => {
    expect(parseCidr("203.0.113.0/24")?.text).toBe("203.0.113.0/24");
    expect(parseCidr(" 203.0.113.7 ")?.text).toBe("203.0.113.7/32");
    expect(parseCidr("2001:DB8::/32")?.text).toBe("2001:db8::/32");
    expect(parseCidr("2001:db8::1")?.text).toBe("2001:db8::1/128");
  });

  it.each(["", "office", "203.0.113.0/33", "2001:db8::/129", "203.0.113.0/24/1", "203.0.113.0/-1", "300.1.1.1", "203.0.113.0/2a"])(
    "rejects %j",
    (value) => expect(parseCidr(value)).toBeNull(),
  );
});

describe("networkDecision", () => {
  it("lets everyone in when restrictions are off", () => {
    expect(networkDecision({ ...OFFICE, enforce: false }, "198.51.100.1")).toEqual({ allowed: true });
  });

  it("allows addresses inside an approved range: IPv4, IPv4-mapped IPv6, IPv6, with or without brackets and port", () => {
    for (const ip of ["203.0.113.10", "::ffff:203.0.113.10", "2001:db8:abcd:12::9", "[2001:db8:abcd::1]:443"]) {
      expect(networkDecision(OFFICE, ip)).toEqual({ allowed: true });
    }
  });

  it("refuses addresses outside, blocked ones even inside an approved range, and an unknown address", () => {
    expect(networkDecision(OFFICE, "198.51.100.1")).toEqual({ allowed: false, reason: "NOT_ALLOWED" });
    expect(networkDecision(OFFICE, "2001:db8:ffff::1")).toEqual({ allowed: false, reason: "NOT_ALLOWED" });
    expect(networkDecision(OFFICE, "203.0.113.66")).toEqual({ allowed: false, reason: "BLOCKED" });
    expect(networkDecision(OFFICE, "unknown")).toEqual({ allowed: false, reason: "UNKNOWN_IP" });
    expect(networkDecision(OFFICE, null)).toEqual({ allowed: false, reason: "UNKNOWN_IP" });
  });

  it("with only a blocked list, refuses just those", () => {
    const blockOnly = { enforce: true, allowed: [], blocked: ["198.51.100.0/24"] };
    expect(networkDecision(blockOnly, "198.51.100.9").allowed).toBe(false);
    expect(networkDecision(blockOnly, "192.0.2.1").allowed).toBe(true);
  });
});

describe("saving a policy", () => {
  const on = (allowedIpRanges: unknown[], blockedIpRanges: unknown[] = []) => ({ enforceIpRestrictions: true, allowedIpRanges, blockedIpRanges });

  it("cleans the lists: trimmed, de-duplicated, single addresses stored as /32 or /128", () => {
    expect(validateNetworkPolicyInput(on(["203.0.113.0/24", "203.0.113.0/24", " 2001:db8:abcd::/48 ", ""], ["203.0.113.66"]), { savingIp: "203.0.113.10", protectSaver: true })).toEqual({
      enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24", "2001:db8:abcd::/48"], blockedIpRanges: ["203.0.113.66/32"],
    });
  });

  it("names every invalid entry", () => {
    const errors = errorsOf(() => validateNetworkPolicyInput(on(["office wifi", "10.0.0.0/40", "203.0.113.0/24"]), { savingIp: "203.0.113.10", protectSaver: true }));
    expect(errors).toContain('"office wifi"');
    expect(errors).toContain('"10.0.0.0/40"');
  });

  it("refuses turning it on with no ranges", () => {
    expect(errorsOf(() => validateNetworkPolicyInput(on([]), { savingIp: "203.0.113.10", protectSaver: true }))).toContain("at least one");
  });

  it("refuses a policy that would block the admin saving it, and shows their address", () => {
    const outside = errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"]), { savingIp: "198.51.100.1", protectSaver: true }));
    expect(outside).toContain("block your own connection");
    expect(outside).toContain("198.51.100.1");
    expect(errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"], ["203.0.113.66"]), { savingIp: "203.0.113.66", protectSaver: true }))).toContain("block your own connection");
    expect(errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"]), { savingIp: null, protectSaver: true }))).toContain("couldn't be read");
  });

  it("always allows turning it off, and a platform admin's save isn't checked against their own address", () => {
    expect(errorsOf(() => validateNetworkPolicyInput({ ...on(["203.0.113.0/24"]), enforceIpRestrictions: false }, { savingIp: "198.51.100.1", protectSaver: true }))).toBe("");
    expect(errorsOf(() => validateNetworkPolicyInput(on(["203.0.113.0/24"]), { savingIp: null, protectSaver: false }))).toBe("");
  });
});

describe("every signed-in request", () => {
  it("works from an approved network", async () => {
    await expect(requireCurrentUser(await requestFrom("203.0.113.10"))).resolves.toMatchObject({ id: "u-1" });
  });

  it("is refused from elsewhere: signed out for getUserFromToken, a 401 that says why for API routes", async () => {
    expect(await getUserFromToken(await token(), "198.51.100.1")).toBeNull();
    expect(await getUserFromToken(await token())).toBeNull(); // no address known → refused
    const failure = await requireCurrentUser(await requestFrom("198.51.100.1")).catch((error) => error);
    expect(failure).toBeInstanceOf(NetworkNotAllowedError);
    const response = serverError("unused", failure);
    expect(response.status).toBe(401);
    expect(response.headers.get("x-auth-reason")).toBe("network");
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: NETWORK_NOT_ALLOWED_MESSAGE });
  });

  it("applies to partner users too", async () => {
    fixtures.getUser.mockResolvedValue(member({ isPartner: true }));
    expect(await getUserFromToken(await token(), "198.51.100.1")).toBeNull();
  });

  it("exempts platform admins and impersonation sessions (break-glass)", async () => {
    fixtures.getUser.mockResolvedValue(member({ isPlatformAdmin: true, platformAdminId: "pa-1" }));
    expect(await getUserFromToken(await token(), "198.51.100.1")).not.toBeNull();
    fixtures.getUser.mockResolvedValue(member());
    expect(await getUserFromToken(await token({ isImpersonating: true, impersonatedBy: "pa-user" }), "198.51.100.1")).not.toBeNull();
  });

  it("leaves workspaces without a policy row alone", async () => {
    fixtures.queryOne.mockImplementation(async () => null);
    await expect(requireCurrentUser(await requestFrom("198.51.100.1"))).resolves.toMatchObject({ id: "u-1" });
  });

  it("reads the policy once a minute, not on every request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let i = 0; i < 3; i++) await requireCurrentUser(await requestFrom("203.0.113.10"));
      expect(policyReads()).toBe(1);
      vi.setSystemTime(Date.now() + 61_000);
      await requireCurrentUser(await requestFrom("203.0.113.10"));
      expect(policyReads()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("writes one audit entry per person and address, not one per refused request", async () => {
    for (let i = 0; i < 5; i++) await requireCurrentUser(await requestFrom("198.51.100.1")).catch(() => undefined);
    expect(refusalAudits()).toBe(1);
    await requireCurrentUser(await requestFrom("198.51.100.2")).catch(() => undefined);
    expect(refusalAudits()).toBe(2);
  });
});
```
- [ ] Step 2: Run `npx vitest run tests/workspace-networks.test.ts`. Expected failure: `Failed to resolve import "@/lib/server/network-not-allowed-error"` (and `@/lib/server/workspace-networks`, `@/lib/sign-in-network-message`): the modules don't exist yet.
- [ ] Step 3: Implementation.
  1. `migrations/0152_ip_allowlist_reset.sql` (the runner wraps the file in a transaction; no `begin/commit`):
```sql
-- Phase A, A1-16 (SEC-12 IP part): "Enforce IP Restrictions" was saved for years but never
-- enforced, and its lists couldn't be set from any screen. From A1-16 the switch is enforced on
-- every request, so a stored "on" must not start refusing people the moment this deploys.
-- Switch it off everywhere; any stored lists are kept. Workspace admins turn it on again from
-- Settings > Security & compliance > Sign-in networks, which refuses a policy that would lock
-- out the admin saving it.
update "SecurityPolicy"
set "enforceIpRestrictions" = false, "updatedAt" = now()
where "enforceIpRestrictions" = true;
```
  2. Create `src/lib/server/client-ip.ts`:
```ts
// The connecting client's address. Caddy is the only ingress (deploy/vps/docker-compose.yml
// publishes no other port) and, from Caddy 2.5, replaces X-Forwarded-For sent by an untrusted
// client with the real remote address, so the first entry is the client (audit SEC-20). Put a
// CDN or load balancer in front of Caddy and this must change first: rate limits, API-key IP
// lists and the workspace sign-in allowlist (A1-16) all depend on it.
export function clientIpFromHeaders(headers: Headers): string | null {
  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor) return forwardedFor.split(",")[0]!.trim() || null;
  const realIp = headers.get("x-real-ip");
  return realIp?.trim() || null;
}
```
  and in `src/lib/server/rate-limit.ts` (one reader of the address for the whole app):
```diff
+import { clientIpFromHeaders } from "@/lib/server/client-ip";
@@
-/** Best-effort client IP extraction behind a reverse proxy (Caddy sets X-Forwarded-For). */
-export function clientIpFromRequest(request: Request): string {
-  const forwardedFor = request.headers.get("x-forwarded-for");
-  if (forwardedFor) return forwardedFor.split(",")[0]!.trim();
-  const realIp = request.headers.get("x-real-ip");
-  if (realIp) return realIp.trim();
-  return "unknown";
-}
+/** Client IP behind Caddy (see client-ip.ts); "unknown" when there is none. */
+export function clientIpFromRequest(request: Request): string {
+  return clientIpFromHeaders(request.headers) ?? "unknown";
+}
```
  3. Create `src/lib/sign-in-network-message.ts`:
```ts
// A1-16: shown when a workspace's sign-in network rule refuses someone (sign-in page, API replies).
// Plain module, so the browser (login page) and the server share the exact wording.
export const NETWORK_NOT_ALLOWED_MESSAGE =
  "Your workspace only allows sign-in from approved networks. Connect from your organisation's network or VPN, or ask your workspace admin.";
```
  4. Create `src/lib/server/network-not-allowed-error.ts`:
```ts
import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";

export type NetworkRefusalReason = "NOT_ALLOWED" | "BLOCKED" | "UNKNOWN_IP";

// A1-16: thrown by requireCurrentUser when the workspace only allows approved networks and this
// request comes from elsewhere. serverError (http.ts) turns it into a 401 that says why.
export class NetworkNotAllowedError extends Error {
  constructor(public readonly reason: NetworkRefusalReason) {
    super("NETWORK_NOT_ALLOWED");
    this.name = "NetworkNotAllowedError";
  }

  get userMessage() {
    return NETWORK_NOT_ALLOWED_MESSAGE;
  }
}
```
  5. Create `src/lib/server/workspace-networks.ts`:
```ts
import { BlockList, isIP } from "node:net";
import { randomUUID } from "crypto";
import { execute, executeAsSystem, jsonbParam, queryOne, queryOneAsSystem } from "@/lib/db/query";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { NetworkNotAllowedError, type NetworkRefusalReason } from "@/lib/server/network-not-allowed-error";

// A1-16 (SEC-12 IP part, ADM-6): a workspace can limit sign-in, and every signed-in request, to
// approved networks. Stored on the workspace's own "SecurityPolicy" row (enforceIpRestrictions,
// allowedIpRanges, blockedIpRanges: columns from the base schema that nothing read before). The
// global row's IP fields are never used: an allowlist only makes sense per workspace. Platform
// admins and impersonation sessions are exempt (auth.ts); API keys keep their own per-key list.

export type WorkspaceNetworkPolicy = { enforce: boolean; allowed: string[]; blocked: string[] };
type CompiledPolicy = WorkspaceNetworkPolicy & { allowList: BlockList; blockList: BlockList };
export type NetworkDecision = { allowed: true } | { allowed: false; reason: NetworkRefusalReason };
export type ParsedRange = { network: string; prefix: number; family: "ipv4" | "ipv6"; text: string };

export const MAX_RANGES_PER_LIST = 100;
const POLICY_CACHE_MS = 60_000;
const REFUSAL_AUDIT_EVERY_MS = 10 * 60_000;

/** An address as it is compared: no brackets, port or zone; IPv4-mapped IPv6 as plain IPv4. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let ip = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) ip = bracketed[1]!;
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (v4WithPort) ip = v4WithPort[1]!;
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  return isIP(ip) ? ip.toLowerCase() : null;
}

/** "203.0.113.0/24", "2001:db8::/32" or one address (stored as /32 or /128). Null when invalid. */
export function parseCidr(input: unknown): ParsedRange | null {
  if (typeof input !== "string") return null;
  const parts = input.trim().split("/");
  if (parts.length > 2) return null;
  const address = parts[0]!.trim();
  const version = isIP(address);
  if (!version) return null;
  const max = version === 4 ? 32 : 128;
  const prefixText = parts[1]?.trim();
  if (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = prefixText === undefined ? max : Number(prefixText);
  if (prefix > max) return null;
  const network = address.toLowerCase();
  return { network, prefix, family: version === 4 ? "ipv4" : "ipv6", text: `${network}/${prefix}` };
}

function compileRanges(ranges: string[]) {
  const list = new BlockList();
  for (const range of ranges) {
    const parsed = parseCidr(range);
    if (parsed) list.addSubnet(parsed.network, parsed.prefix, parsed.family);
  }
  return list;
}

function compilePolicy(policy: WorkspaceNetworkPolicy): CompiledPolicy {
  return { ...policy, allowList: compileRanges(policy.allowed), blockList: compileRanges(policy.blocked) };
}

function asRangeList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!parseCidr(item)) : [];
}

/** The rule. Blocked ranges win; with an approved list, only addresses inside it pass. */
export function networkDecision(policy: WorkspaceNetworkPolicy, rawIp: string | null | undefined): NetworkDecision {
  if (!policy.enforce) return { allowed: true };
  const compiled = "allowList" in policy ? (policy as CompiledPolicy) : compilePolicy(policy);
  const ip = normalizeIp(rawIp);
  if (!ip) return { allowed: false, reason: "UNKNOWN_IP" };
  const family = isIP(ip) === 4 ? "ipv4" : "ipv6";
  if (compiled.blocked.length && compiled.blockList.check(ip, family)) return { allowed: false, reason: "BLOCKED" };
  if (compiled.allowed.length && !compiled.allowList.check(ip, family)) return { allowed: false, reason: "NOT_ALLOWED" };
  return { allowed: true };
}

// Per-process cache: the check runs on every signed-in request, the policy changes rarely.
const policyCache = new Map<string, { loadedAt: number; policy: CompiledPolicy }>();

export async function getWorkspaceNetworkPolicy(tenantId: string): Promise<CompiledPolicy> {
  const cached = policyCache.get(tenantId);
  if (cached && Date.now() - cached.loadedAt < POLICY_CACHE_MS) return cached.policy;
  // Pre-auth read: runs before the request's tenant context exists, so the system pool.
  const row = await queryOneAsSystem<{ enforceIpRestrictions: boolean; allowedIpRanges: unknown; blockedIpRanges: unknown }>(
    `select "enforceIpRestrictions", "allowedIpRanges", "blockedIpRanges" from "SecurityPolicy" where "tenantId" = $1 limit 1`,
    [tenantId],
  );
  const policy = compilePolicy({ enforce: !!row?.enforceIpRestrictions, allowed: asRangeList(row?.allowedIpRanges), blocked: asRangeList(row?.blockedIpRanges) });
  policyCache.set(tenantId, { loadedAt: Date.now(), policy });
  return policy;
}

export function forgetWorkspaceNetworkPolicy(tenantId: string) {
  policyCache.delete(tenantId);
}

/** Sign-in routes: may this address sign in to this workspace? */
export async function isNetworkAllowedForWorkspace(tenantId: string, ip: string | null) {
  return networkDecision(await getWorkspaceNetworkPolicy(tenantId), ip).allowed;
}

// One audit row per person and address every 10 minutes per process: a browser polling from the
// wrong network must not flood the audit log.
const lastRefusalAudit = new Map<string, number>();

export function resetNetworkRefusalAuditForTests() {
  lastRefusalAudit.clear();
}

async function auditRefusal(user: { id: string; tenantId: string }, ip: string | null, reason: NetworkRefusalReason) {
  const key = `${user.id}|${ip ?? "unknown"}`;
  const now = Date.now();
  if (now - (lastRefusalAudit.get(key) ?? 0) < REFUSAL_AUDIT_EVERY_MS) return;
  if (lastRefusalAudit.size > 10_000) lastRefusalAudit.clear();
  lastRefusalAudit.set(key, now);
  await executeAsSystem(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
     values ($1, $2, $3, 'NETWORK_NOT_ALLOWED', 'AUTH', $3, null, null, $4, null, $5)`,
    [randomUUID(), user.tenantId, user.id, { ip, reason, stage: "request" }, new Date(now).toISOString()],
  ).catch(() => undefined);
}

/** Every signed-in request (auth.ts). Throws NetworkNotAllowedError when refused. */
export async function assertWorkspaceNetworkAllowed(user: { id: string; tenantId: string }, ip: string | null) {
  const decision = networkDecision(await getWorkspaceNetworkPolicy(user.tenantId), ip);
  if (decision.allowed) return;
  await auditRefusal(user, ip, decision.reason);
  throw new NetworkNotAllowedError(decision.reason);
}

export type NetworkPolicyInput = { enforceIpRestrictions: boolean; allowedIpRanges: string[]; blockedIpRanges: string[] };

export class NetworkPolicyValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super("NETWORK_POLICY_INVALID");
    this.name = "NetworkPolicyValidationError";
  }
}

function cleanList(value: unknown, label: string, errors: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push(`${label} must be a list.`);
    return [];
  }
  const out: string[] = [];
  for (const entry of value) {
    const text = typeof entry === "string" ? entry.trim() : "";
    if (!text) continue;
    const parsed = parseCidr(text);
    if (!parsed) {
      errors.push(`"${text.slice(0, 60)}" isn't an IP address or range. Use a form like 203.0.113.0/24, 203.0.113.7 or 2001:db8::/32.`);
      continue;
    }
    if (!out.includes(parsed.text)) out.push(parsed.text);
  }
  if (out.length > MAX_RANGES_PER_LIST) errors.push(`${label} can hold at most ${MAX_RANGES_PER_LIST} entries.`);
  return out;
}

/**
 * Checks a save. With `protectSaver` (a workspace admin saving their own workspace) a policy that
 * would refuse `savingIp` is rejected, so nobody locks themselves out. Turning it off always passes.
 */
export function validateNetworkPolicyInput(raw: unknown, opts: { savingIp: string | null; protectSaver: boolean }): NetworkPolicyInput {
  const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const errors: string[] = [];
  const allowedIpRanges = cleanList(body.allowedIpRanges, "Approved networks", errors);
  const blockedIpRanges = cleanList(body.blockedIpRanges, "Blocked networks", errors);
  const enforceIpRestrictions = body.enforceIpRestrictions === true;
  if (enforceIpRestrictions && allowedIpRanges.length === 0 && blockedIpRanges.length === 0) {
    errors.push("Add at least one approved network before turning restrictions on.");
  }
  if (!errors.length && enforceIpRestrictions && opts.protectSaver) {
    const ip = normalizeIp(opts.savingIp);
    if (!ip) {
      errors.push("Your current IP address couldn't be read, so restrictions can't be turned on from this connection.");
    } else if (!networkDecision({ enforce: true, allowed: allowedIpRanges, blocked: blockedIpRanges }, ip).allowed) {
      errors.push(`This would block your own connection (your current IP address is ${ip}). Add it to the approved networks, or take it off the blocked ones, before saving.`);
    }
  }
  if (errors.length) throw new NetworkPolicyValidationError(errors);
  return { enforceIpRestrictions, allowedIpRanges, blockedIpRanges };
}

export type StoredNetworkPolicy = NetworkPolicyInput & { id: string | null };

export async function readWorkspaceNetworkPolicy(tenantId: string): Promise<StoredNetworkPolicy> {
  const row = await queryOne<{ id: string; enforceIpRestrictions: boolean; allowedIpRanges: unknown; blockedIpRanges: unknown }>(
    `select id, "enforceIpRestrictions", "allowedIpRanges", "blockedIpRanges" from "SecurityPolicy" where "tenantId" = $1 limit 1`,
    [tenantId],
  );
  return {
    id: row?.id ?? null,
    enforceIpRestrictions: !!row?.enforceIpRestrictions,
    allowedIpRanges: asRangeList(row?.allowedIpRanges),
    blockedIpRanges: asRangeList(row?.blockedIpRanges),
  };
}

// A workspace row replaces the global row for EVERY setting (getEffectiveSecurityPolicy), and
// getOrCreateSecurityPolicy inserts column defaults. So a workspace's first network save copies
// the rules it uses today; otherwise its password, session and two-factor rules would silently
// change to the defaults.
const COPIED_ON_CREATE = [
  "minPasswordLength", "requireUppercase", "requireLowercase", "requireNumbers", "requireSpecialChars",
  "passwordExpiryDays", "preventPasswordReuse", "sessionTimeoutMinutes", "maxConcurrentSessions",
  "enforceSessionTimeout", "maxLoginAttempts", "lockoutDurationMinutes", "mfaEnforcementMode",
  "mfaEnforcedSince", "mfaGracePeriodDays", "privilegedActionApprovalRequired",
  "reassignmentApprovalRequired", "reassignmentLimitCount", "reassignmentLimitWindowDays",
] as const;

export async function saveWorkspaceNetworkPolicy(tenantId: string, input: NetworkPolicyInput) {
  const before = await readWorkspaceNetworkPolicy(tenantId);
  if (!before.id) {
    const effective = await getEffectiveSecurityPolicy(tenantId);
    const columns = COPIED_ON_CREATE.map((key) => `"${key}"`).join(", ");
    const placeholders = COPIED_ON_CREATE.map((_, index) => `$${index + 3}`).join(", ");
    await execute(
      `insert into "SecurityPolicy" (id, "tenantId", ${columns}, "createdAt", "updatedAt")
       values ($1, $2, ${placeholders}, now(), now()) on conflict ("tenantId") do nothing`,
      [randomUUID(), tenantId, ...COPIED_ON_CREATE.map((key) => effective[key])],
    );
  }
  // jsonb arrays go through jsonbParam (node-postgres misserializes a raw array); an empty list is
  // stored as SQL null, like the column's default.
  const row = await queryOne<{ id: string }>(
    `update "SecurityPolicy" set "enforceIpRestrictions" = $1, "allowedIpRanges" = $2, "blockedIpRanges" = $3, "updatedAt" = now()
     where "tenantId" = $4 returning id`,
    [
      input.enforceIpRestrictions,
      input.allowedIpRanges.length ? jsonbParam(input.allowedIpRanges) : null,
      input.blockedIpRanges.length ? jsonbParam(input.blockedIpRanges) : null,
      tenantId,
    ],
  );
  if (!row) throw new Error("SECURITY_POLICY_UPDATE_FAILED");
  forgetWorkspaceNetworkPolicy(tenantId);
  return { before, after: { id: row.id, ...input } as StoredNetworkPolicy };
}
```
  6. `src/lib/server/auth.ts`:
```diff
-import { cookies } from "next/headers";
+import { cookies, headers } from "next/headers";
 import * as pgAuth from "@/lib/repositories/auth-admin-postgres";
 import { assertGeneralRateLimit } from "@/lib/server/rate-limit";
 import { validateSession, touchSessionIfStale } from "@/lib/server/sessions";
+import { clientIpFromHeaders } from "@/lib/server/client-ip";
+import { NetworkNotAllowedError } from "@/lib/server/network-not-allowed-error";
+import { assertWorkspaceNetworkAllowed } from "@/lib/server/workspace-networks";
@@
-async function resolveUserFromPayload(payload: JwtPayload) {
+async function resolveUserFromPayload(payload: JwtPayload, clientIp: string | null) {
@@
   touchSessionIfStale(payload.sid, validation.row.lastActiveAt).catch(() => undefined);
 
+  // A1-16 (SEC-12): a workspace limited to approved networks refuses every request from
+  // elsewhere, not only the sign-in. Platform admins (the stored value, before A1-6's two-factor
+  // switch below) and impersonation sessions are exempt: they are how a locked-out workspace is
+  // helped. Throws NetworkNotAllowedError; getCurrentUser/getUserFromToken treat it as signed
+  // out, requireCurrentUser lets it through so the reply says why (http.ts serverError).
+  if (user.tenantId && !user.isPlatformAdmin && !payload.isImpersonating) {
+    await assertWorkspaceNetworkAllowed({ id: user.id, tenantId: user.tenantId }, clientIp);
+  }
+
   // WP07 (F04): make this request's tenant/user/role visible to the db query layer for the rest
@@
-export async function getUserFromToken(token: string) {
-  const payload = await verifyAuthToken(token);
-  if (!payload) return null;
-  return resolveUserFromPayload(payload);
-}
-
-export async function getCurrentUser(request?: Request) {
-  const bearerToken = request ? readBearerToken(request) : null;
-  const cookieSession = bearerToken ? null : await getSessionFromCookie();
-  const token = bearerToken ?? cookieSession?.token ?? null;
-
-  if (!token) {
-    return null;
-  }
-
-  return getUserFromToken(token);
-}
+// Throws NetworkNotAllowedError (A1-16); the entry points below decide what that means.
+async function resolveToken(token: string, clientIp: string | null) {
+  const payload = await verifyAuthToken(token);
+  if (!payload) return null;
+  return resolveUserFromPayload(payload, clientIp);
+}
+
+function signedOutWhenNetworkRefused(error: unknown): null {
+  if (error instanceof NetworkNotAllowedError) return null;
+  throw error;
+}
+
+// `clientIp`: the caller's address. Without one, a workspace that limits networks refuses.
+export async function getUserFromToken(token: string, clientIp: string | null = null) {
+  return resolveToken(token, clientIp).catch(signedOutWhenNetworkRefused);
+}
+
+// The connecting address: from the Request when there is one, otherwise from the current Next
+// request's headers (callers of getCurrentUser() with no argument). Null outside a request.
+async function requestClientIp(request?: Request) {
+  if (request) return clientIpFromHeaders(request.headers);
+  try {
+    return clientIpFromHeaders(await headers());
+  } catch {
+    return null;
+  }
+}
+
+async function currentUserOrThrow(request?: Request) {
+  const bearerToken = request ? readBearerToken(request) : null;
+  const cookieSession = bearerToken ? null : await getSessionFromCookie();
+  const token = bearerToken ?? cookieSession?.token ?? null;
+  if (!token) return null;
+  return resolveToken(token, await requestClientIp(request));
+}
+
+export async function getCurrentUser(request?: Request) {
+  return currentUserOrThrow(request).catch(signedOutWhenNetworkRefused);
+}
@@ async function requireCurrentUserResolved(request?: Request) {
-  const user = await getCurrentUser(request);
+  // currentUserOrThrow, not getCurrentUser: a network refusal must reach serverError (a 401 that
+  // says why), not become a bare "UNAUTHORIZED".
+  const user = await currentUserOrThrow(request);
@@ const IMPERSONATION_READ_ONLY_PREFIXES = [
   "/api/settings/api-keys",
+  "/api/settings/security/networks",
 ];
```
  (Update the comment above `IMPERSONATION_READ_ONLY_PREFIXES` to add "sign-in networks" to its list.) The SSE route (`api/notifications/sse/route.ts`) re-checks with `requireCurrentUser(request)` on its interval, so an open stream from a refused address closes too.
  7. `src/lib/server/http.ts`:
```diff
 import { ModuleAccessError } from "@/lib/server/module-access-error";
+import { NetworkNotAllowedError } from "@/lib/server/network-not-allowed-error";
@@
   if (error instanceof ModuleAccessError) return forbidden(error.userMessage);
+  // A1-16: the workspace only allows approved networks (thrown from requireCurrentUser). 401 so
+  // the browser goes to the sign-in page; X-Auth-Reason lets it say why there (lib/api.ts).
+  if (error instanceof NetworkNotAllowedError) {
+    return NextResponse.json({ code: "USER_MESSAGE", message: error.userMessage }, { status: 401, headers: { "X-Auth-Reason": "network" } });
+  }
```
  Routes that check `error.message === "UNAUTHORIZED"` first are unaffected (the message is `NETWORK_NOT_ALLOWED`) and fall through to `serverError`.
  8. Sign-in routes. `src/app/api/auth/login/route.ts`:
```diff
-import { badRequest, serverError, tooManyRequests, unauthorized } from "@/lib/server/http";
+import { badRequest, serverError, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
+import { isNetworkAllowedForWorkspace } from "@/lib/server/workspace-networks";
+import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";
@@ after the deactivated-account check (line 202), before the MFA block
+  // A1-16 (SEC-12): a workspace limited to approved networks. Checked after the password, so
+  // the rule isn't revealed to someone without it, and before the second factor. Platform
+  // admins are exempt (break-glass), as for suspension above.
+  if (!platformAdmin && user.tenantId && !(await isNetworkAllowedForWorkspace(user.tenantId, ip))) {
+    await logLoginFailure(user, "network_not_allowed", ip);
+    return userMessage(NETWORK_NOT_ALLOWED_MESSAGE, 403);
+  }
```
  `src/app/api/auth/mfa/verify/route.ts` (the address can change between the two steps):
```diff
-import { badRequest, tooManyRequests, unauthorized } from "@/lib/server/http";
+import { badRequest, tooManyRequests, unauthorized, userMessage } from "@/lib/server/http";
+import { isNetworkAllowedForWorkspace } from "@/lib/server/workspace-networks";
+import { NETWORK_NOT_ALLOWED_MESSAGE } from "@/lib/sign-in-network-message";
@@
   if (!platformAdmin && user.status && user.status !== "ACTIVE") {
     return unauthorized("This account has been deactivated. Contact your administrator.");
   }
+  // A1-16 (SEC-12): same network rule as the password step.
+  const ip = clientIpFromRequest(request);
+  if (!platformAdmin && user.tenantId && !(await isNetworkAllowedForWorkspace(user.tenantId, ip))) {
+    return userMessage(NETWORK_NOT_ALLOWED_MESSAGE, 403);
+  }
@@
-  const ip = clientIpFromRequest(request);
   const { accessToken, expiresInSeconds } = await issueSessionForUser(user, {
```
  `src/app/api/auth/change-expired-password/route.ts`: the same three imports (`userMessage` added to the `http` import), the same block after its deactivated-account check (line 34, before `changeExpiredPassword`), and delete the later `const ip = clientIpFromRequest(request);` (line 43).
  9. `src/lib/api.ts` (lines 87-91):
```diff
             if (response.status === 401 && typeof window !== 'undefined') {
                 // Avoid redirect loop if already on login
                 if (!window.location.pathname.includes('/login')) {
-                    window.location.href = loginPathFromHere({ expired: 'true' });
+                    // A1-16: a workspace limited to approved networks says so on the sign-in page.
+                    const networkRefused = response.headers.get('x-auth-reason') === 'network';
+                    window.location.href = loginPathFromHere(networkRefused ? { network: 'blocked' } : { expired: 'true' });
                 }
             }
```
  `src/app/login/page.tsx` — import `NETWORK_NOT_ALLOWED_MESSAGE` from `@/lib/sign-in-network-message`, and add next to the existing mount effect (line 37):
```tsx
    // A1-16: sent here because the workspace only allows approved networks (lib/api.ts).
    useEffect(() => {
        if (new URLSearchParams(window.location.search).get("network") === "blocked") setSubmitError(NETWORK_NOT_ALLOWED_MESSAGE);
    }, []);
```
  (`react-hooks/set-state-in-effect` is off in `eslint.config.mjs:25`.)
  10. Create `src/app/api/settings/security/networks/route.ts`:
```ts
import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { createAuditLog } from "@/lib/server/crm";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import {
  MAX_RANGES_PER_LIST, NetworkPolicyValidationError, normalizeIp, readWorkspaceNetworkPolicy,
  saveWorkspaceNetworkPolicy, validateNetworkPolicyInput,
} from "@/lib/server/workspace-networks";

// A1-16: Settings > Security & compliance > Sign-in networks. Workspace admins only; read-only
// while impersonating (auth.ts IMPERSONATION_READ_ONLY_PREFIXES). `currentIp` is the address the
// server sees for this admin, shown so they can add it before turning restrictions on.
function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof NetworkPolicyValidationError) return userMessage(error.errors.join(" "), 400);
  return serverError(fallback, error);
}

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const policy = await readWorkspaceNetworkPolicy(user.tenantId);
    return NextResponse.json({ ...policy, currentIp: normalizeIp(clientIpFromHeaders(request.headers)), maxRanges: MAX_RANGES_PER_LIST });
  } catch (error) {
    return errorResponse(error, "Failed to load sign-in networks");
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const savingIp = normalizeIp(clientIpFromHeaders(request.headers));
    const input = validateNetworkPolicyInput(await request.json().catch(() => null), { savingIp, protectSaver: true });
    const { before, after } = await saveWorkspaceNetworkPolicy(user.tenantId, input);
    await createAuditLog(user, "SECURITY_POLICY_NETWORKS_UPDATED", "SECURITY_POLICY", after.id ?? user.tenantId, before, after, { savedFromIp: savingIp });
    return NextResponse.json({ ...after, currentIp: savingIp, maxRanges: MAX_RANGES_PER_LIST });
  } catch (error) {
    return errorResponse(error, "Failed to save sign-in networks");
  }
}
```
  11. Create `src/app/api/platform-admin/security/policy/[tenantId]/networks/route.ts` (the recovery path):
```ts
import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { createAuditLog } from "@/lib/server/crm";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { NetworkPolicyValidationError, readWorkspaceNetworkPolicy, saveWorkspaceNetworkPolicy, validateNetworkPolicyInput } from "@/lib/server/workspace-networks";

// A1-16: platform admins see and change a workspace's sign-in networks; this is how a workspace
// that locked itself out gets back in. No own-address check: platform admins are never
// restricted. The global default policy has no network list (it would apply to every workspace).
type Params = { params: Promise<{ tenantId: string }> };
const GLOBAL_REFUSED = "Sign-in networks are set per workspace, not on the global default.";

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof NetworkPolicyValidationError) return userMessage(error.errors.join(" "), 400);
  return serverError(fallback, error);
}

export async function GET(request: Request, { params }: Params) {
  try {
    await requirePlatformAdmin(request);
    const { tenantId } = await params;
    if (tenantId === "global") return badRequest(GLOBAL_REFUSED);
    return NextResponse.json(await readWorkspaceNetworkPolicy(tenantId));
  } catch (error) {
    return errorResponse(error, "Failed to load sign-in networks");
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { tenantId } = await params;
    if (tenantId === "global") return badRequest(GLOBAL_REFUSED);
    const input = validateNetworkPolicyInput(await request.json().catch(() => null), { savingIp: null, protectSaver: false });
    const { before, after } = await saveWorkspaceNetworkPolicy(tenantId, input);
    await createAuditLog({ id: admin.id, tenantId }, "SECURITY_POLICY_NETWORKS_UPDATED", "SECURITY_POLICY", after.id ?? tenantId, before, after, { by: "platform_admin" });
    return NextResponse.json(after);
  } catch (error) {
    return errorResponse(error, "Failed to save sign-in networks");
  }
}
```
  12. Create `src/app/dashboard/settings/security/networks/page.tsx`:
```tsx
"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { Section } from "@/components/common/section";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

type NetworkPolicy = { enforceIpRestrictions: boolean; allowedIpRanges: string[]; blockedIpRanges: string[]; currentIp: string | null; maxRanges: number };

const toText = (ranges: string[]) => ranges.join("\n");
const toList = (text: string) => text.split(/[\s,]+/).map((part) => part.trim()).filter(Boolean);

// Settings > Security & compliance > Sign-in networks (A1-16, SEC-12). The server refuses a
// policy that would block the admin saving it and names every invalid entry.
export default function SignInNetworksPage() {
    const enforceId = useId();
    const allowedId = useId();
    const blockedId = useId();
    const errorId = useId();
    const [policy, setPolicy] = useState<NetworkPolicy | null>(null);
    const [failed, setFailed] = useState(false);
    const [enforce, setEnforce] = useState(false);
    const [allowed, setAllowed] = useState("");
    const [blocked, setBlocked] = useState("");
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);

    const apply = useCallback((data: NetworkPolicy) => {
        setPolicy(data);
        setEnforce(data.enforceIpRestrictions);
        setAllowed(toText(data.allowedIpRanges));
        setBlocked(toText(data.blockedIpRanges));
    }, []);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            apply(await apiFetch<NetworkPolicy>("/settings/security/networks"));
        } catch {
            setFailed(true);
        }
    }, [apply]);
    useEffect(() => { load(); }, [load]);

    const save = async (event: React.FormEvent) => {
        event.preventDefault();
        setError("");
        setSaving(true);
        try {
            apply(await apiFetch<NetworkPolicy>("/settings/security/networks", {
                method: "PUT",
                body: JSON.stringify({ enforceIpRestrictions: enforce, allowedIpRanges: toList(allowed), blockedIpRanges: toList(blocked) }),
            }));
            toast.success(enforce ? "Sign-in is now limited to approved networks" : "Sign-in networks saved");
        } catch (caught: any) {
            setError(caught?.message || "The sign-in networks couldn't be saved.");
        } finally {
            setSaving(false);
        }
    };

    const addCurrentIp = () => {
        const ip = policy?.currentIp;
        if (!ip || toList(allowed).includes(ip)) return;
        setAllowed((text) => (text.trim() ? `${text.trim()}\n${ip}` : ip));
    };

    return (
        <div className="min-w-0 max-w-4xl">
            <PageHeader title="Sign-in networks" description="Only allow sign-in, and everything after it, from your organisation's networks." />
            {failed ? <ErrorState variant="inline" description="The sign-in networks couldn't be loaded." onRetry={load} /> : policy === null ? (
                <p role="status" className="text-sm text-muted-foreground">Loading…</p>
            ) : (
                <form onSubmit={save} noValidate>
                    <Section layout="split" id="restriction" title="Restriction" description="People outside these networks can't sign in, and anyone already signed in is signed out on their next action. Platform support staff are never restricted, so they can help if your team is locked out. API keys keep their own IP lists.">
                        <div className="flex items-center justify-between gap-4 rounded-md border border-border px-3 py-2">
                            <Label htmlFor={enforceId} className="min-w-0 text-sm font-medium leading-5">Only allow sign-in from approved networks</Label>
                            <Switch id={enforceId} checked={enforce} onCheckedChange={setEnforce} />
                        </div>
                        <p className="mt-2 text-sm text-muted-foreground">
                            Your current IP address: <span className="font-mono text-foreground">{policy.currentIp ?? "unknown"}</span>
                        </p>
                    </Section>
                    <Section layout="split" id="approved" title="Approved networks" description={`One address or range per line, IPv4 or IPv6, up to ${policy.maxRanges}. For example 203.0.113.0/24, 203.0.113.7 or 2001:db8::/32.`}>
                        <Label htmlFor={allowedId} className="sr-only">Approved networks</Label>
                        <Textarea id={allowedId} rows={6} className="font-mono" value={allowed} onChange={(event) => setAllowed(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? errorId : undefined} />
                        <Button type="button" variant="outline" size="sm" className="mt-2" onClick={addCurrentIp} disabled={!policy.currentIp}>
                            <Plus className="size-4" />Add my current IP address
                        </Button>
                    </Section>
                    <Section layout="split" id="blocked" title="Blocked networks" description="Refused even when they are inside an approved network. Optional.">
                        <Label htmlFor={blockedId} className="sr-only">Blocked networks</Label>
                        <Textarea id={blockedId} rows={3} className="font-mono" value={blocked} onChange={(event) => setBlocked(event.target.value)} aria-invalid={!!error || undefined} aria-describedby={error ? errorId : undefined} />
                    </Section>
                    {error ? <p id={errorId} role="alert" className="mt-2 text-sm text-destructive">{error}</p> : null}
                    <div className="mt-4 flex justify-end">
                        <Button type="submit" isLoading={saving}>Save</Button>
                    </div>
                </form>
            )}
        </div>
    );
}
```
  `src/lib/settings-pages.ts`: add `Network` to the lucide import (lines 2-6) and after the "API keys" entry (line 58):
```ts
    { group: "security", title: "Sign-in networks", href: `${base}/security/networks`, icon: Network, description: "Only allow sign-in from your organisation's networks.", keywords: ["ip", "ip address", "allowlist", "whitelist", "ip restrictions", "cidr", "vpn", "office network"] },
```
  13. `src/app/platform-admin/security-policies/page.tsx` (after A1-7):
```diff
-import { Edit, Loader2, Lock, Save, Shield, X } from "lucide-react";
+import { Edit, Loader2, Lock, Network, Save, Shield, X } from "lucide-react";
 import { apiFetch } from "@/lib/api";
+import { useConfirm } from "@/components/common/dialogs-provider";
@@ (after interface SecurityPolicy)
+type NetworkPolicy = { enforceIpRestrictions: boolean; allowedIpRanges: string[]; blockedIpRanges: string[] };
@@ (after updateField, above `if (!isPlatformAdmin)`: hooks must run before the early return)
+    // A1-16: a workspace's sign-in networks. Platform admins are never restricted; "Turn off
+    // restrictions" is the recovery path when a workspace has locked itself out.
+    const confirm = useConfirm();
+    const [networks, setNetworks] = useState<NetworkPolicy | null>(null);
+    const [turningOff, setTurningOff] = useState(false);
+    const selectedTenantId = selectedPolicy?.tenantId ?? null;
+    useEffect(() => {
+        setNetworks(null);
+        if (!selectedTenantId || !isPlatformAdmin) return;
+        apiFetch<NetworkPolicy>(`/platform-admin/security/policy/${selectedTenantId}/networks`).then(setNetworks).catch(() => setNetworks(null));
+    }, [selectedTenantId, isPlatformAdmin]);
+
+    const turnOffNetworks = async () => {
+        if (!selectedTenantId || !networks) return;
+        const ok = await confirm({
+            title: `Turn off sign-in network restrictions for ${selectedPolicy?.tenantName || "this workspace"}?`,
+            description: "Everyone in the workspace can sign in from any network again. The approved and blocked lists are kept, so the workspace's admins can turn it back on.",
+            confirmLabel: "Turn off restrictions",
+            destructive: true,
+        });
+        if (!ok) return;
+        setTurningOff(true);
+        try {
+            setNetworks(await apiFetch<NetworkPolicy>(`/platform-admin/security/policy/${selectedTenantId}/networks`, {
+                method: "PUT",
+                body: JSON.stringify({ ...networks, enforceIpRestrictions: false }),
+            }));
+            toast.success("Restrictions turned off. Every server picks this up within a minute.");
+        } catch (caught: any) {
+            toast.error(caught?.message || "Restrictions couldn't be turned off");
+        } finally {
+            setTurningOff(false);
+        }
+    };
@@ (after the Multi-Factor Authentication </Card>, where A1-7 removed "Audit & Compliance")
+                    {selectedPolicy.tenantId && networks && (
+                        <Card className="gap-4 rounded-lg py-5 2xl:col-span-2">
+                            <CardHeader className="gap-1 px-5">
+                                <CardTitle className="flex items-center gap-2 text-base">
+                                    <Network className="h-5 w-5 text-primary" />
+                                    Sign-in networks
+                                </CardTitle>
+                                <CardDescription>
+                                    Set by the workspace&apos;s admins in Settings &gt; Security &amp; compliance &gt; Sign-in networks.
+                                    Platform admins are never restricted.
+                                </CardDescription>
+                            </CardHeader>
+                            <CardContent className="space-y-2 px-5 text-sm">
+                                <p>{networks.enforceIpRestrictions ? "Restricted to approved networks." : "Not restricted."}</p>
+                                {networks.allowedIpRanges.length > 0 && <p className="break-words">Approved: <span className="font-mono">{networks.allowedIpRanges.join(", ")}</span></p>}
+                                {networks.blockedIpRanges.length > 0 && <p className="break-words">Blocked: <span className="font-mono">{networks.blockedIpRanges.join(", ")}</span></p>}
+                                {networks.enforceIpRestrictions && (
+                                    <Button variant="outline" size="sm" onClick={turnOffNetworks} isLoading={turningOff}>Turn off restrictions</Button>
+                                )}
+                            </CardContent>
+                        </Card>
+                    )}
```
  14. Tests that run the real `auth.ts` without a database mock: add one line to `tests/user-role-admin-authorization.test.ts` (after line 25) and to `tests/platform-admin-mfa.test.ts` (A1-6, after its `vi.mock("@/lib/server/sessions", …)`):
```ts
vi.mock("@/lib/server/workspace-networks", () => ({ assertWorkspaceNetworkAllowed: vi.fn().mockResolvedValue(undefined) }));
```
  and in `tests/setup.ts` give the `next/headers` mock a `headers` export (lines 21-23):
```diff
 vi.mock("next/headers", () => ({
   cookies: async () => ({ get: () => undefined, getAll: () => [] }),
+  headers: async () => new Headers(),
 }));
```
  15. Create `scripts/ip-allowlist-smoke.ts`:
```ts
/**
 * Local-only real-database check of the workspace sign-in IP allowlist (Phase A, A1-16):
 *   - without a restriction, sign-in works from anywhere;
 *   - invalid ranges and a policy that blocks the saving admin are refused;
 *   - the workspace's first network save keeps its password, session and two-factor rules;
 *   - with restrictions on, sign-in from outside is refused with the clear message, from inside
 *     (IPv4 and IPv6) it works;
 *   - an existing session stops working from outside or from a blocked address, and keeps
 *     working from inside;
 *   - refused requests write one audit row, not one per request;
 *   - turning restrictions off (the platform-admin recovery path) lets everyone back in.
 * Temporary tenant, removed afterwards.
 * Run: npx tsx scripts/ip-allowlist-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { getPool } from "../src/lib/db/pool";
import { getUserFromToken } from "../src/lib/server/auth";
import { POST as login } from "../src/app/api/auth/login/route";
import { getEffectiveSecurityPolicy } from "../src/lib/server/security-policy";
import {
  NetworkPolicyValidationError, resetNetworkRefusalAuditForTests, saveWorkspaceNetworkPolicy, validateNetworkPolicyInput,
} from "../src/lib/server/workspace-networks";
import { NETWORK_NOT_ALLOWED_MESSAGE } from "../src/lib/sign-in-network-message";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const INSIDE = "203.0.113.10";
const OUTSIDE = "198.51.100.20";

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refusedWith = (run: () => unknown) => {
    try {
      run();
      return "";
    } catch (error) {
      return error instanceof NetworkPolicyValidationError ? error.errors.join(" ") : String(error);
    }
  };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'IP allowlist smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke rep', '{"recordAccess":"OWN"}', now())`, [roleId, tenantId]);
    const password = "Smoke-Pass-2026!";
    const userId = randomUUID();
    const email = `ip.${userId.slice(0, 8)}@smoke.invalid`;
    await q(
      `insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Smoke', $4, $5, 'ACTIVE', now())`,
      [userId, tenantId, email, await bcrypt.hash(password, 10), roleId],
    );
    const signIn = (ip: string) => login(new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ email, password }),
    }));
    const auditCount = async (sql: string) => Number((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and ${sql}`, [tenantId])).rows[0].n);

    // No restriction yet.
    const first = await signIn(OUTSIDE);
    const token = first.cookies.get("token")?.value;
    check(first.status === 200 && token, "without a restriction, sign-in works from anywhere");

    // Save rules.
    check(refusedWith(() => validateNetworkPolicyInput({ enforceIpRestrictions: true, allowedIpRanges: ["office"] }, { savingIp: INSIDE, protectSaver: true })).includes('"office"'), "an invalid range is refused by name");
    check(refusedWith(() => validateNetworkPolicyInput({ enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24"] }, { savingIp: OUTSIDE, protectSaver: true })).includes(OUTSIDE), "an admin can't save a policy that blocks their own address");

    const rulesBefore = await getEffectiveSecurityPolicy(tenantId);
    await saveWorkspaceNetworkPolicy(tenantId, validateNetworkPolicyInput(
      { enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24", "2001:db8:abcd::/48"], blockedIpRanges: ["203.0.113.66"] },
      { savingIp: INSIDE, protectSaver: true },
    ));
    const rulesAfter = await getEffectiveSecurityPolicy(tenantId);
    check(
      rulesAfter.minPasswordLength === rulesBefore.minPasswordLength && rulesAfter.sessionTimeoutMinutes === rulesBefore.sessionTimeoutMinutes
        && rulesAfter.maxConcurrentSessions === rulesBefore.maxConcurrentSessions && rulesAfter.mfaEnforcementMode === rulesBefore.mfaEnforcementMode,
      "the workspace's first network save keeps its password, session and two-factor rules",
    );
    const stored = (await q(`select "allowedIpRanges", "blockedIpRanges" from "SecurityPolicy" where "tenantId" = $1`, [tenantId])).rows[0];
    check(
      JSON.stringify(stored.allowedIpRanges) === JSON.stringify(["203.0.113.0/24", "2001:db8:abcd::/48"]) && JSON.stringify(stored.blockedIpRanges) === JSON.stringify(["203.0.113.66/32"]),
      "ranges are stored as jsonb arrays in canonical form",
    );

    // Sign-in.
    const outside = await signIn(OUTSIDE);
    check(outside.status === 403 && (await outside.json()).message === NETWORK_NOT_ALLOWED_MESSAGE && !outside.cookies.get("token"), "sign-in from outside is refused with the clear message");
    check((await signIn(INSIDE)).status === 200, "sign-in from inside works");
    check(await auditCount(`action = 'LOGIN_FAILED' and diff->>'stage' = 'network_not_allowed'`) >= 1, "a refused sign-in is in the audit log");

    // Every request, for a session that already existed.
    check(!(await getUserFromToken(token!, OUTSIDE)), "an existing session stops working from outside");
    check(!!(await getUserFromToken(token!, INSIDE)), "the same session works from inside");
    check(!(await getUserFromToken(token!, "203.0.113.66")), "a blocked address inside an approved range is refused");
    resetNetworkRefusalAuditForTests();
    const refusalsBefore = await auditCount(`action = 'NETWORK_NOT_ALLOWED'`);
    for (let i = 0; i < 5; i++) await getUserFromToken(token!, "198.51.100.77");
    check((await auditCount(`action = 'NETWORK_NOT_ALLOWED'`)) - refusalsBefore === 1, "five refused requests write one audit row");

    check((await signIn("2001:db8:abcd::42")).status === 200, "IPv6 sign-in from inside works");

    // Recovery: turned off (as the platform-admin card does), everyone is back in at once.
    await saveWorkspaceNetworkPolicy(tenantId, validateNetworkPolicyInput(
      { enforceIpRestrictions: false, allowedIpRanges: ["203.0.113.0/24"] },
      { savingIp: null, protectSaver: false },
    ));
    check((await signIn(OUTSIDE)).status === 200, "turning restrictions off lets sign-in from anywhere again");

    console.log(`ip-allowlist-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    await q(`delete from "UserSession" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    await q(`delete from "PasswordHistory" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
```
  (The script signs in exactly 5 times, the login route's per-email limit per 15 minutes when `REDIS_URL` is set; add sign-ins only together with a fresh email. Default `maxConcurrentSessions` is 3 and at most two sessions exist before the session checks, so the first token isn't evicted.)
- [ ] Step 4: Run `npx vitest run tests/workspace-networks.test.ts`. Expected: 25 pass (9 range, 4 decision, 5 save, 7 request cases).
- [ ] Step 5: Verify:
  - `npm run db:migrate:local` → 0152 applies. Before deploying, on production (read-only): `select "tenantId", "allowedIpRanges", "blockedIpRanges" from "SecurityPolicy" where "enforceIpRestrictions" = true;` → expected no rows; any row listed is a workspace whose old dead switch is turned off by 0152 (nothing changes for its users).
  - `npx vitest run tests/workspace-networks.test.ts tests/auth.test.ts tests/platform-admin-mfa.test.ts tests/user-role-admin-authorization.test.ts tests/impersonation-guard.test.ts tests/security-policy.test.ts tests/security-policy-unenforced.test.ts` → pass.
  - `npm run test` → pass. A test that fails with `Missing env var: DATABASE_URL` thrown from `workspace-networks.ts`, or `No "queryOneAsSystem" export is defined on the "@/lib/db/query" mock`, runs the real `auth.ts` for a workspace user without a database mock: add the `vi.mock("@/lib/server/workspace-networks", …)` line from Step 3.14. (`tests/auth.test.ts` needs nothing: its query mock answers `[]`/`null` for `"SecurityPolicy"`, which means "not restricted".)
  - `npx tsx scripts/ip-allowlist-smoke.ts` → `ip-allowlist-smoke: 14 checks passed`; `npx tsx scripts/session-revocation-smoke.ts` → still passes.
  - `/usr/bin/grep -rn "assertWorkspaceNetworkAllowed\|isNetworkAllowedForWorkspace" src` → `auth.ts`, `auth/login/route.ts`, `auth/mfa/verify/route.ts`, `auth/change-expired-password/route.ts` (plus the definitions). `/usr/bin/grep -rn "x-forwarded-for" src` → only `client-ip.ts`.
  - `npx tsc --noEmit -p .` → clean; `npm run lint:crm` → clean.
  - Manual (local): Settings › Security & compliance › Sign-in networks shows your address (locally `::1` or `127.0.0.1`). Approved `203.0.113.0/24` only + switch on + Save → refused, naming your address. "Add my current IP address" + Save → saved. In another browser, `curl -i -H "Cookie: token=<rep's cookie>" -H "X-Forwarded-For: 198.51.100.1" http://localhost:3000/api/leads` → 401 with the message and `X-Auth-Reason: network`; in the app, a refused rep lands on `/login?network=blocked` with the message. Platform admin › Security policies → the workspace's "Sign-in networks" card → "Turn off restrictions" → the rep can work again.
  - **Production, after deploy and before any customer turns it on (SEC-20):** as a workspace admin, `curl -s -H "Cookie: token=<admin cookie>" -H "X-Forwarded-For: 198.51.100.1" https://<crm host>/api/settings/security/networks | jq .currentIp` → must print your real public address, **not** `198.51.100.1`. If it prints `198.51.100.1`, Caddy is passing client-supplied `X-Forwarded-For` through: don't enable restrictions for anyone until Caddy is fixed (see Risks).

---

## Decisions needed from the owner

1. **Which existing "All records" roles stay admins when "All records" stops meaning admin (A1-1)?** Today every "All records" role is a full workspace admin. A1-2 ends that; the migration decides who keeps admin.
   - **A. (Recommended, planned as the default)** Keep admin only for "All records" roles whose *Admin & Settings* level was never set (seeded/scripted roles from before the setting existed). Roles built in the role dialog with Admin & Settings at No access/Read/Write lose admin — they were never meant to be admins. Plus a lock-out guard: a workspace that would have no admin keeps its active "All records" roles as admins.
   - B. Keep admin for every "All records" role (no one loses anything; the hole stays open for existing roles until each customer reviews them by hand).
   - C. Keep admin only for roles named like "admin" (fragile: "Finance & Payout Admin" in the demo seed is explicitly *not* an admin).
   - Before deploying, run the read-only query in A1-1 Step 5 on production and send each affected customer the list of roles that lose admin.

2. **Sign-in IP allowlist: hide now or build now (A1-7)?** — **Answered 2026-12-03 (owner decision 7): B, build it in phase A.** A1-7 is amended and A1-16 added.
   - A. Hide the switches in phase A; build a real workspace sign-in IP allowlist (CIDR list, admin bypass, audit) later as an enterprise feature when a university RFP asks for it. Aggregators/ed-tech (the launch segment) rarely require it.
   - **B. (Chosen)** Build it in phase A (≈2–3 days: check at login and on every request in `resolveUserFromPayload`, platform-admin bypass, lock-out safety, UI under Settings › Security).

3. **Should SCIM be allowed to deactivate or delete a workspace administrator (A1-3)?** A leaked `users:write` key could deactivate every admin (a lock-out, not a takeover; the vendor can restore it).
   - **A. (Recommended, planned)** Allow it: normal off-boarding from the identity provider must work, and the takeover paths (email change, admin role) are closed.
   - B. Refuse deactivating the *last* active admin through SCIM (ties in with ADM-4's "last admin" guard, which belongs to another section).

4. **Are partner users subject to the workspace's sign-in networks (A1-16)?** Partner users (counsellors at agencies, channel partners) sign in to the same workspace but work from their own offices, so an institution's campus allowlist would lock them out.
   - **A. (Recommended, planned)** Yes, like everyone else in the workspace. The allowlist is a security promise the institution makes about *all* access to its data; a workspace that has partners adds the partners' office ranges (or doesn't turn restrictions on). Simple to explain, no hole.
   - B. Partners are exempt: the list applies to staff only. Easier for partner-heavy workspaces, but "only from our network" is then not true for every account, and an admin may not realise it. One extra condition (`!user.isPartner`) in `resolveUserFromPayload` and the three sign-in routes, plus a line on the settings page.
   - C. A per-workspace choice ("Also apply to partner users", default on). About half a day more (a column via a migration, a switch on the page).

5. **Should the workspace's sign-in networks also apply to the v1 API (API keys) (A1-16)?**
   - **A. (Recommended, planned)** No. API keys are used by servers and integrations, not people; each key already has its own IP allowlist (Settings › Security & compliance › API keys), which stays as it is. Applying the people list to keys would break integrations hosted outside the office network (form tools, ad platforms, the website). SCIM keys are likewise unaffected.
   - B. Yes: a key call from outside the workspace list is refused too, unless the key has its own list. About half a day more; also needs the API-key list to accept CIDR ranges (today it matches exact addresses only, `api-keys-postgres.ts:233-236`).

## Risks / notes for the executor

- **Encryption key is now load-bearing for sign-in.** After A1-12, `MARKETPLACE_SECRET_ENCRYPTION_KEY` decrypts every TOTP seed; after A1-9..A1-11, every API key and integration secret. Losing or changing it locks out every two-factor user (admins can reset two-factor per user) and breaks every integration. Before deploying A1-9..A1-13: confirm the key is set in the VPS `.env` for **both** `web` and `worker`, and that it is included in the off-server backup plan (phase B) — stored separately from the database backup, never in the same bucket.
- **Deploy order.** A1-1 + A1-2 in one deploy. The A1-13 backfill only after the deploy containing A1-9..A1-12 is live in both `web` and `worker` (an old worker reading a sealed `secretConfig` would fail to send). Readers accept plain text, so the reverse (code first, backfill later) is always safe; rolling the *code* back after the backfill is not — keep the pre-deploy database backup and roll forward instead.
- **Platform admins (A1-6).** Every platform admin without two-factor loses platform screens at their next request after deploy. Tell them in advance. Locally, set `ALLOW_PLATFORM_ADMIN_WITHOUT_MFA=true` in `.env.local` (ignored in production) or enrol the local platform admin.
- **Tests that build platform-admin users through `getUserFromToken`/`requireCurrentUser`** need `mfaEnabled: true` after A1-6 (Verify step lists how to find them). Fixtures passed directly into server functions are unaffected.
- **Test mock surface changes.** A1-4 renames the mocked TOTP function in `tests/mfa.test.ts` (`verifyTotpToken` → `matchTotpStep`) and makes `execute` return a row count; A1-5 and A1-12 then edit the same test. Do them in order A1-4 → A1-5 → A1-12.
- **Other sections touching the same files.** SEC-3 (SMTP → nodemailer) edits `sendSmtpEmail` in `communications.ts`; it keeps reading `provider.secretConfig`, which A1-10 now opens in `getProviderForMessage` — no conflict, but rebase carefully. SEC-6/SEC-11 may add an outbound guard to `pushExternalIntegration`; A1-10's push test then needs that guard mocked (`vi.mock("@/lib/server/outbound-request-guard", …)` as in `tests/communications.test.ts`). ADM-4 (last-admin guard) should use `isTenantAdminPermissions` from A1-2.
- **SCIM default role (A1-3).** Workspaces whose default SCIM role is an admin role will get 403 on provisioning after deploy; the Verify query finds them (expected none at launch).
- **The role dialog (A1-2)** keeps "All records" selectable for any role; only its description changes. A clearer separate "Workspace administrator" switch (ADM-1's UI suggestion) is optional polish — the existing "Admin & Settings: Full — makes the role a workspace admin" control already is that switch.
- **Not covered here (follow-up):** telephony webhook secret and click-to-call headers in `IntegrationSetting(TELEPHONY).config` are still plain text; the telephony settings GET returns `config` to the browser, so encrypting needs a decrypt-on-read in that route plus the rotation in `rotateTelephonyWebhookSecret`. Same pattern as A1-11, about half a day.
- **MFA notifications (A1-5)** go through the platform's system SMTP; until `SYSTEM_SMTP_HOST`/`SYSTEM_EMAIL_FROM` are set they are skipped silently (same as password reset). White-label sender domains come in phase C.
- **Sign-in networks: lock-out recovery (A1-16).** The save refuses a policy that blocks the admin saving it, but a workspace can still lock itself out later (the office's ISP changes its address, the VPN moves, the only admin travels). Recovery procedure, to give support staff and put in the customer onboarding notes:
  1. The customer contacts support through a channel that proves who they are (the named contact on the contract).
  2. A platform admin (two-factor on, A1-6) opens Platform admin › Security policies, picks the workspace and presses **Turn off restrictions** on its "Sign-in networks" card. This is audit-logged (`SECURITY_POLICY_NETWORKS_UPDATED`, `by: platform_admin`) in the workspace's own audit log, and the lists are kept.
  3. Within a minute (the per-process cache) everyone can sign in again; the workspace admin fixes the list from the new network and turns it back on.
  4. If the platform page itself is unreachable: `update "SecurityPolicy" set "enforceIpRestrictions" = false, "updatedAt" = now() where "tenantId" = '<id>';` on the production database (takes effect within 60 s), and note it in the support log.
  Platform admins and impersonation sessions are never restricted, so support can always look inside the workspace while it is locked.
- **Sign-in networks trust `X-Forwarded-For` only because Caddy is the only way in (A1-16, audit SEC-20).** `client-ip.ts` reads the first `X-Forwarded-For` entry. That is the real client only while (a) Caddy is the sole ingress (only Caddy publishes ports, `deploy/vps/docker-compose.yml:268-270`; `web:3000` must never be published) and (b) Caddy replaces an untrusted client's `X-Forwarded-For` (Caddy ≥ 2.5 default, no `trusted_proxies` configured). If either stops being true, anyone can claim an approved address by sending the header, and the allowlist (and every rate limit and API-key IP list) becomes decoration. Run the production check in A1-16 Step 5 after the deploy and before any customer turns restrictions on. Adding a CDN or load balancer later: first set Caddy's `trusted_proxies` to exactly that provider's ranges (Caddy then puts the real client first), then re-run the check.
- **IPv6 and changing addresses (A1-16).** Many Indian ISPs and mobile networks give IPv6 and change addresses often. An office on dual-stack needs both its IPv4 and IPv6 ranges in the list, or people are refused depending on which one their browser picks. Staff working from home or on mobile data are refused unless the institution has a VPN with a fixed exit address. Say this in the sales conversation before a customer turns it on; the self-lock-out check only protects the admin who saves.
- **Cache delay (A1-16).** The policy is cached for 60 s per server process. A save clears the cache in the process that handled it, so with today's single `web` process a change applies at once; with more processes, within a minute. A refused person is signed out on their next action, not instantly (the notifications stream re-checks on its own interval).
- **`/usr/bin/grep`**, not the shell `grep`, for every verification search (the wrapper skips files). macOS has no `timeout`.
