# A5 — Exports, record editing, settings that do nothing, scores and module defaults

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


## Section summary

This section closes six launch blockers from docs/PRODUCT_READINESS_AUDIT.md §3/§10. Each was checked against the code on 2026-12-03:

| Finding | Still true? | What we do |
|---|---|---|
| SEC-5 exports skip role/module/admin checks | **Yes.** `src/app/api/exports/route.ts:16-21` only calls `requireCurrentUser`. `/api/exports` is not in `PERMISSION_MODULES` (`src/lib/module-access.ts:24-48`). `fetchExportRows` (`src/lib/server/exports.ts:369-707`) has no scope for PARTNERS or AUDIT_LOGS. ACTIVITIES is limited only by `createdBy` for OWN users. PAYOUTS has no limit for TEAM users. `sensitiveColumnsForExport` (`:766-775`) returns `[]` when `columns` is `[]`, and `fetchExportRows` ignores `columns` completely, so the file always has every column. | A5-1 per-module access rules (checked again when the worker runs the export). A5-2 approval decided from the columns the file will really contain. |
| BE-17 concurrent edits overwrite each other | **Yes.** Leads: `src/lib/repositories/leads-postgres.ts:634-692`. Opportunities: `src/lib/repositories/opportunities-postgres.ts:634-679`. The record edit form (`src/components/common/DynamicFormRenderer.tsx:160-185`) PATCHes **every** form field, so B's save writes A's old values back. Inline status/stage changes already send one field. | A5-3 (leads) and A5-4 (opportunities): update only the fields sent, and read the row `for update` inside the transaction so the audit diff and stage history are right. A5-5: the edit form sends only the fields the person changed. No conflict refusal: the last save wins for the fields it changed (owner decision 25). |
| UX-63 personal currency relabels amounts | **Yes.** `src/providers/general-settings-provider.tsx:29` and `src/components/account/personal-preferences.tsx:222-229`. | A5-6 removes the personal currency override. Amounts always use the workspace currency. |
| ADM-7 "Hindi" does nothing / ADM-6 "Enforce audit logging" does nothing | **Yes.** Nothing reads `language` apart from the settings page and the provider. Audit logging always runs, so `enforceAuditLogging` (`src/app/platform-admin/security-policies/page.tsx:387-392`) is never read. | A5-7 removes the Language picker and the audit-logging switch. IP restrictions and spam protection belong to other planners and are left alone. |
| ADM-8 / PA-4 unbuilt modules requestable and on by default | **Yes.** `listModulesForTenantAdmin` (`src/lib/server/module-access.ts:19-40`) returns every catalogue row. `resolveTenantProvisioning` (`src/lib/tenant-provisioning.ts:24-37`) and the create-tenant dialog (`src/app/platform-admin/tenants/create-tenant-dialog.tsx:65`) default every module to on. "Not built" is a private set in `module-health.ts:51`. | A5-8 adds one source of truth (`src/lib/module-availability.ts`) and enforces it on the server. A5-9 sets provisioning defaults and adds migration 0161. A5-10 updates the tenant and platform-admin module screens. |
| Voice bots on by default (migration 0142 + "no row = enabled") | **Yes.** | A5-9: new workspaces start with it off. Migration 0161 switches it off for every existing workspace that has never created a bot. Workspaces with bots keep it. |
| ML scores (owner: off in phase A) / ML-5 / ML-8 | **Yes.** Self-learning recompute also **overwrites `Lead.score`** with the model's probability (`self-learning-scoring.ts:1691-1697`, `:1758-1763`). Rule scores are only recalculated when an admin clicks "Recompute All" (`admin-modules.ts:589-631`). New leads are inserted with `score = 0` (`leads-postgres.ts:529-530`). | A5-11: a platform switch `MODEL_SCORING_ENABLED` (default off) that stops training, promotion, model scoring and ml-service calls, and hides stored predictive scores without deleting them. A5-12 keeps rule scores current (on create/update, plus a one-time recompute). A5-13 and A5-14 update every screen that shows predictive data, and remove the ML-8 controls that do nothing. |

**What existing workspaces will notice after this section (plain words):**
- Some exports they used to run now say "Your role can't export this data". Non-admins can no longer export the audit log, partners or payouts. TEAM users get only the activities they can see.
- If a workspace has export rules for fields like `email`, a lead export now waits for approval even when the button sent no column list. That is the rule working as intended.
- Saving a lead or opportunity from the edit form no longer undoes a colleague's change to a field you didn't touch. If two people change the **same** field, the later save wins; there is no "changed by someone else" message (owner decision 25).
- "Currency" disappears from My account › Preferences. Anyone who had picked USD sees ₹ again (the real currency). "Language" disappears from Workspace profile. "Enforce Audit Logging" disappears from platform security policies.
- Tenant admins no longer see Counseling, Quality Management or DevOps & Ops on Settings › Modules. Voice bots is off for every workspace that never built a bot.
- Reps: the **Score** column on Leads now shows the **rule score** (0–100 from the workspace's scoring rules), with a tooltip saying so. The "Scoring" tab on lead and opportunity pages is gone. So are the band/probability/"confidence"/"duplicate risk"/"suggested close date" panels, the "Score band" and "Likelihood" filters, and the opportunity Score column. Saved views or automations that filter on score band now match nothing (see Risks). Next-best-action suggestions keep working; they no longer get a model input.
- Admins: Settings › Automation › Lead scoring shows only **Rules**, with a note: "Model-based scoring is switched off while we improve it. Scores come from your rules below." Stored model scores and model versions stay in the database untouched.

**Effort:** about 5–6 developer-days as first planned; owner decision 25 removes about half a day (no stale-record helper, 409 mapping or reload UI), so **about 4.5–5.5 days**.

Task order: A5-1 → A5-2 (same file). A5-3 → A5-4 → A5-5 (A5-5 relies on A5-3/A5-4 writing only the fields sent). A5-6 and A5-7 can go anywhere. A5-8 → A5-9 → A5-10. A5-11 needs A5-8. A5-12 needs A5-3. A5-13 and A5-14 need A5-11.

---

### Task A5-1: Exports follow each module's own access rules  (fixes: SEC-5)
**Why:** Today any signed-in person, partners included, can export the whole audit log and partner list. TEAM users can export every payout and activity in the workspace. Each export must follow the same rule as that module's own list screen, both when it is requested and again when the worker builds the file, because roles can change in between and scheduled reports run later.

**Files:**
- Modify `src/lib/server/exports.ts`: the `TenantUser` type (`:52-57`), `ownerScoped` (`:109-112`), the ACTIVITIES branch (`:473-514`), `fetchExportContent` (`:709-761`), `createExportRequestForUser` (`:784-848`), `processExportRequest` (`:991-999`).
- Modify `src/app/api/exports/route.ts` (`:16-28`).
- Create `tests/export-access.test.ts`.
- Modify `tests/exports-audit-logging.test.ts` (`:87-101`, the "accepts AUDIT_LOGS" test now needs an admin user).

**Interfaces:**
- Consumes: `canUseModule(user, key, need)` from `src/lib/module-access.ts:75`; `applyActivityScopeClause(clauses, values, user, tenantIdParam, activityRef)` from `src/lib/repositories/activities-postgres.ts:117`; `canCurrentUserAccessPayoutModule(user)` from `src/lib/server/payouts.ts:520` (loaded with a dynamic import to avoid an import cycle).
- Produces (exported from `src/lib/server/exports.ts`):
  - `export function exportAccessDenial(user: TenantUser, moduleName: ExportModuleName): string | null`. Returns null when allowed. Otherwise it returns a reason code: `"PARTNER"`, `"ADMIN_ONLY"`, `"MODULE_DISABLED:<KEY>"` or `"ROLE:<permission module>"`.
  - `export async function assertExportAllowed(user: TenantUser, moduleName: ExportModuleName): Promise<void>`. Throws `Error("EXPORT_NOT_ALLOWED")`.
  - Route: `POST /api/exports` → 403 `{ message: "Your role can't export this data. Ask an admin if you need it." }`.

The rules, matching each list screen (`/api/partners` and `/api/payouts` use `requireTenantAdmin`; the audit log screen shows non-admins only their own entries, `crm.ts:526-532`):

| Export | Admin | Internal non-admin | Partner |
|---|---|---|---|
| LEADS, OPPORTUNITIES | yes | yes if role module `leads` / `opportunities` ≥ read (record scope applies as today) | yes (OWN scope applies as today) |
| ACTIVITIES | yes | yes if `activities` ≥ read; rows limited to activities linked to records they can see | no |
| TASKS, REPORTS, FORMS | yes | yes if `tasks` / `reports` / `forms` ≥ read | no |
| PARTNERS, AUDIT_LOGS | yes | **no** | no |
| PAYOUTS | yes | **no** | yes, own payouts only, and only when `canCurrentUserAccessPayoutModule` says yes |

Tenant modules: an export also needs its workspace module to be on: OPPORTUNITIES→`OPPORTUNITIES`, PARTNERS→`PARTNERS`, PAYOUTS→`PAYOUTS` and `PARTNERS`, FORMS→`FORMS`. This reads `user.moduleEntitlements`, which `getCurrentUserById` already returns (`auth-admin-postgres.ts:303`). Platform admins skip the module check, as everywhere else.

- [ ] Step 1: failing test. Create `tests/export-access.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => {
  const query = vi.fn();
  const queryOne = vi.fn();
  const execute = vi.fn();
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute, jsonbParam: (v: unknown) => v };
});
const jobQueueMocks = vi.hoisted(() => ({ enqueueExportJob: vi.fn().mockResolvedValue(undefined) }));
const authMocks = vi.hoisted(() => ({ getCurrentUserById: vi.fn() }));
const payoutMocks = vi.hoisted(() => ({ canCurrentUserAccessPayoutModule: vi.fn() }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: vi.fn() }));
vi.mock("@/lib/storage/file-storage", () => ({ writePrivateFile: vi.fn(), readPrivateFile: vi.fn(), deletePrivateFile: vi.fn() }));
vi.mock("@/lib/server/job-queue", () => jobQueueMocks);
vi.mock("@/lib/repositories/auth-admin-postgres", () => authMocks);
vi.mock("@/lib/server/crm", () => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), exportCustomReportForTenant: vi.fn(), exportFormSubmissionsForTenant: vi.fn() }));
vi.mock("@/lib/server/partner-invoices", () => ({ generateCycleFinanceCsv: vi.fn() }));
vi.mock("@/lib/server/inbuilt-reports", () => ({}));
vi.mock("@/lib/server/payouts", () => payoutMocks);

import { createExportRequestForUser, exportAccessDenial, fetchExportRows, processExportRequest } from "@/lib/server/exports";

const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
const rep = { id: "rep-1", tenantId: "tenant-a", isTenantAdmin: false, role: { permissions: { recordAccess: "OWN" } } };
const teamLead = { id: "lead-1", tenantId: "tenant-a", teamId: "team-1", isTenantAdmin: false, role: { permissions: { recordAccess: "TEAM" } } };
const partner = { id: "partner-1", tenantId: "tenant-a", isPartner: true, role: { permissions: { isPartnerRole: true } } };

describe("exportAccessDenial (SEC-5)", () => {
  it("keeps the audit log and the partner list for admins", () => {
    expect(exportAccessDenial(rep, "AUDIT_LOGS")).toBe("ADMIN_ONLY");
    expect(exportAccessDenial(teamLead, "PARTNERS")).toBe("ADMIN_ONLY");
    expect(exportAccessDenial(admin, "AUDIT_LOGS")).toBeNull();
    expect(exportAccessDenial(admin, "PARTNERS")).toBeNull();
  });

  it("lets only admins and partners (their own) export payouts", () => {
    expect(exportAccessDenial(teamLead, "PAYOUTS")).toBe("ADMIN_ONLY");
    expect(exportAccessDenial(admin, "PAYOUTS")).toBeNull();
    expect(exportAccessDenial(partner, "PAYOUTS")).toBeNull();
  });

  it("refuses partners everything except leads, opportunities and their payouts", () => {
    for (const moduleName of ["ACTIVITIES", "TASKS", "PARTNERS", "REPORTS", "FORMS", "AUDIT_LOGS"] as const) {
      expect(exportAccessDenial(partner, moduleName)).toBe("PARTNER");
    }
    expect(exportAccessDenial(partner, "LEADS")).toBeNull();
  });

  it("follows the role's module permission", () => {
    const noLeads = { ...rep, role: { permissions: { recordAccess: "OWN", modules: { leads: "none" } } } };
    expect(exportAccessDenial(noLeads, "LEADS")).toBe("ROLE:leads");
    expect(exportAccessDenial(rep, "LEADS")).toBeNull();
  });

  it("refuses an export whose workspace module is off", () => {
    expect(exportAccessDenial({ ...rep, moduleEntitlements: { OPPORTUNITIES: "DISABLED" } }, "OPPORTUNITIES")).toBe("MODULE_DISABLED:OPPORTUNITIES");
    expect(exportAccessDenial({ ...admin, moduleEntitlements: { PAYOUTS: "SUSPENDED" } }, "PAYOUTS")).toBe("MODULE_DISABLED:PAYOUTS");
  });
});

describe("createExportRequestForUser access", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    jobQueueMocks.enqueueExportJob.mockReset().mockResolvedValue(undefined);
    payoutMocks.canCurrentUserAccessPayoutModule.mockReset();
  });

  it("refuses a non-admin audit-log export and stores nothing", async () => {
    await expect(createExportRequestForUser(rep, { moduleName: "AUDIT_LOGS" })).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
    expect(jobQueueMocks.enqueueExportJob).not.toHaveBeenCalled();
  });

  it("refuses a partner whose payout access is off", async () => {
    payoutMocks.canCurrentUserAccessPayoutModule.mockResolvedValue(false);
    await expect(createExportRequestForUser(partner, { moduleName: "PAYOUTS" })).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });
});

describe("processExportRequest re-checks access", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    authMocks.getCurrentUserById.mockReset();
  });

  it("fails a queued audit-log export when the requester is no longer an admin", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "export-1", tenantId: "tenant-a", userId: "rep-1", moduleName: "AUDIT_LOGS", status: "QUEUED" })
      .mockResolvedValueOnce({ id: "export-1", status: "FAILED", error: "Your role can no longer export this data." });
    authMocks.getCurrentUserById.mockResolvedValue(rep);
    dbMocks.execute.mockResolvedValue(1);

    const result = await processExportRequest("export-1");

    expect(result?.status).toBe("FAILED");
    const failCall = dbMocks.execute.mock.calls.find((call) => String(call[0]).includes("status = 'FAILED'"));
    expect(failCall?.[1]).toEqual(["Your role can no longer export this data.", expect.any(String), "export-1"]);
    expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes("status = 'RUNNING'"))).toBe(false);
  });
});

describe("activities export scope", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
  });

  it("limits a TEAM user to activities on leads or opportunities they can see", async () => {
    await fetchExportRows(teamLead, "ACTIVITIES", {});
    const sql = String(dbMocks.query.mock.calls[0][0]);
    expect(sql).toContain('exists (select 1 from "Lead" scope_l where scope_l.id = a."leadId"');
    expect(sql).toContain('exists (select 1 from "Opportunity" scope_o where scope_o.id = a."opportunityId"');
    expect(sql).not.toContain('a."createdBy" = $');
  });

  it("adds no scope for an ALL-access admin", async () => {
    await fetchExportRows(admin, "ACTIVITIES", {});
    expect(String(dbMocks.query.mock.calls[0][0])).not.toContain("scope_l");
  });
});
```
- [ ] Step 2: run `npx vitest run tests/export-access.test.ts`. Expected failure: `exportAccessDenial` is not exported (TypeError: not a function). The AUDIT_LOGS create test resolves instead of rejecting.
- [ ] Step 3: implementation in `src/lib/server/exports.ts`.
  1. Add imports at the top:
```ts
import { canUseModule } from "@/lib/module-access";
import { applyActivityScopeClause } from "@/lib/repositories/activities-postgres";
```
  2. Replace the `TenantUser` type (`:52-57`):
```ts
type TenantUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  role?: { permissions?: any } | string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  permissionTemplates?: Array<{ permissions?: any }> | null;
  moduleEntitlements?: Record<string, string> | null;
};
```
  3. Below `ownerScoped` (`:109-112`) add:
```ts
function isPartnerUser(user: TenantUser) {
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  return !!user.isPartner || !!permissions?.isPartnerRole;
}

// SEC-5: who may export what -- the same rule as each module's own list screen. The partner
// list, payouts and the audit log are admin screens (requireTenantAdmin / crm.ts audit filter);
// partners may export only leads and opportunities in their own scope and their own payouts.
const EXPORT_ACCESS: Record<ExportModuleName, { permissionModule: string | null; tenantModules: string[]; adminOnly?: boolean; partnerAllowed?: boolean }> = {
  LEADS: { permissionModule: "leads", tenantModules: [], partnerAllowed: true },
  OPPORTUNITIES: { permissionModule: "opportunities", tenantModules: ["OPPORTUNITIES"], partnerAllowed: true },
  ACTIVITIES: { permissionModule: "activities", tenantModules: [] },
  TASKS: { permissionModule: "tasks", tenantModules: [] },
  PARTNERS: { permissionModule: "partners", tenantModules: ["PARTNERS"], adminOnly: true },
  PAYOUTS: { permissionModule: "payouts", tenantModules: ["PAYOUTS", "PARTNERS"], adminOnly: true, partnerAllowed: true },
  REPORTS: { permissionModule: "reports", tenantModules: [] },
  FORMS: { permissionModule: "forms", tenantModules: ["FORMS"] },
  AUDIT_LOGS: { permissionModule: null, tenantModules: [], adminOnly: true },
};

/** Why this person may not export this module, or null when they may. */
export function exportAccessDenial(user: TenantUser, moduleName: ExportModuleName): string | null {
  const rule = EXPORT_ACCESS[moduleName];
  const admin = !!(user.isTenantAdmin || user.isPlatformAdmin);
  const partner = isPartnerUser(user);
  if (partner && !rule.partnerAllowed) return "PARTNER";
  if (rule.adminOnly && !admin && !partner) return "ADMIN_ONLY";
  if (!user.isPlatformAdmin) {
    for (const key of rule.tenantModules) {
      const status = user.moduleEntitlements?.[key];
      if (status === "DISABLED" || status === "SUSPENDED") return `MODULE_DISABLED:${key}`;
    }
  }
  if (rule.permissionModule && !canUseModule(user, rule.permissionModule, "read")) return `ROLE:${rule.permissionModule}`;
  return null;
}

export async function assertExportAllowed(user: TenantUser, moduleName: ExportModuleName) {
  if (exportAccessDenial(user, moduleName)) throw new Error("EXPORT_NOT_ALLOWED");
  if (moduleName === "PAYOUTS" && isPartnerUser(user)) {
    const { canCurrentUserAccessPayoutModule } = await import("@/lib/server/payouts");
    if (!(await canCurrentUserAccessPayoutModule(user as any))) throw new Error("EXPORT_NOT_ALLOWED");
  }
}
```
  4. ACTIVITIES branch: replace
```ts
    const clauses = [tenantClause(user, values, "a")];
    applySelectedExportIds(clauses, values, filters, "a");
```
  with
```ts
    const clauses = [tenantClause(user, values, "a")];
    // SEC-5: the Activities list rule -- OWN/TEAM users see an activity only when its linked
    // lead or opportunity is one they can see (activities-postgres.ts applyActivityScopeClause).
    applyActivityScopeClause(clauses, values, user as any, user.tenantId ? values.length : null, "a");
    applySelectedExportIds(clauses, values, filters, "a");
```
  and delete the block
```ts
    if (own) {
      values.push(user.id);
      clauses.push(`a."createdBy" = $${values.length}`);
    }
```
  (`own` is still used by PAYOUTS. Leave its declaration.)
  5. `createExportRequestForUser`: directly after `if (!EXPORT_MODULES.has(moduleName)) throw new Error("INVALID_EXPORT_MODULE");` add
```ts
  await assertExportAllowed(user, moduleName);
```
  6. `processExportRequest`: replace
```ts
  const requester = await getCurrentUserById(request.userId);
  if (!requester) throw new Error("EXPORT_REQUEST_USER_NOT_FOUND");
  const user = requester as TenantUser;
```
  with
```ts
  const requester = await getCurrentUserById(request.userId);
  if (!requester) throw new Error("EXPORT_REQUEST_USER_NOT_FOUND");
  const user = requester as TenantUser;
  // SEC-5: checked again when the file is built -- the person's role may have changed since they
  // asked, and scheduled report deliveries run long after the schedule was saved.
  try {
    await assertExportAllowed(user, request.moduleName);
  } catch {
    await executeAsSystem(
      `update "ExportRequest" set status = 'FAILED', error = $1, "updatedAt" = $2, "leaseExpiresAt" = null where id = $3 and status <> 'COMPLETED'`,
      ["Your role can no longer export this data.", new Date().toISOString(), exportRequestId],
    );
    return queryOneAsSystem<ExportRequestRow>(`select * from "ExportRequest" where id = $1 limit 1`, [exportRequestId]);
  }
```
  7. `src/app/api/exports/route.ts` POST catch: add before the `serverError` line
```ts
    if (error instanceof Error && error.message === "EXPORT_NOT_ALLOWED") return forbidden("Your role can't export this data. Ask an admin if you need it.");
```
  and add `forbidden` to the import from `@/lib/server/http`.
  8. `tests/exports-audit-logging.test.ts`: in the test "accepts AUDIT_LOGS as a valid export module (evidence export)", call `createExportRequestForUser({ ...user, isTenantAdmin: true }, …)` and expect `createAuditLog` to be called with `expect.objectContaining({ id: "user-1" })` as its first argument.
- [ ] Step 4: run `npx vitest run tests/export-access.test.ts tests/exports-audit-logging.test.ts tests/export-field-masking.test.ts tests/export-filter-grouping.test.ts tests/export-formats.test.ts tests/report-schedules.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` (0 errors) and `npm run lint:crm` (clean). Then a manual check as a non-admin rep in a local workspace:
  - Settings › Security › Audit log has no usable export for them. Calling `POST /api/exports {"moduleName":"AUDIT_LOGS"}` from the browser console returns 403 with the message above.
  - Activities › Export as a TEAM user: the file holds only activities on their team's records.
  - As a partner, "My payouts › Export" still works.

### Task A5-2: Sensitive-field approval follows the columns the file will contain  (fixes: SEC-5, last bullet)
**Why:** The approval check only looks at the `columns` the browser sends, but the file always contains every column. So sending `columns: []` (which the list pages already do) skips approval completely. The decision must be made from what the export will actually write.

**Files:**
- Modify `src/lib/server/exports.ts`: `sensitiveColumnsForExport` (`:766-775`) and its call in `createExportRequestForUser` (`:803-804`).
- Modify `tests/exports-audit-logging.test.ts` (`:167-192`, the "sensitive-field approval gate" describe).
- Modify `src/app/dashboard/settings/security/export-rules/page.tsx` (`:74`, `:77`, the descriptions only).

**Interfaces:**
- Produces: `export async function sensitiveColumnsForExport(tenantId: string, moduleName: ExportModuleName): Promise<string[]>`. It returns the rule field keys that this export will include. The `columns` argument is gone; `input.columns` is still stored on the request row as before.
- Matching: a rule's `fieldKey` matches when, after lower-casing and removing everything except letters and digits, it equals a built-in key of that export (table below), or an active custom field's key or label (LEADS and OPPORTUNITIES add every active custom field, the same set `appendCustomFieldColumns` writes, `exports.ts:333-366`). REPORTS and FORMS exports have columns that depend on the report or form, so **every** rule for those two modules applies.

Built-in keys per export (they mirror the SELECT lists in `fetchExportRows`):
```
LEADS          name email phone company status source ownerId score createdAt
OPPORTUNITIES  title leadId opportunityTypeId stageId amount priority ownerId expectedCloseDate createdAt
ACTIVITIES     typeId leadId opportunityId outcome notes dueAt completedAt slaStatus createdBy createdAt
TASKS          title status priority ownerId leadId opportunityId dueAt completedAt createdAt
PARTNERS       name email partnerOrganizationId status partnerLoginRole canAccessPayouts createdAt
PAYOUTS        partnerOrganizationId partnerId status totalCommissionAmount isHeld holdReason createdAt
AUDIT_LOGS     createdAt userId email action entityType entityId reviewStatus flagged flagReason legalHold
```

- [ ] Step 1: failing test. In `tests/exports-audit-logging.test.ts`, replace the whole `describe("sensitive-field approval gate", …)` block with:
```ts
  describe("sensitive-field approval gate", () => {
    it("queues immediately when the module has no rules", async () => {
      dbMocks.query.mockResolvedValueOnce([]); // no sensitive-field rules
      dbMocks.execute.mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", status: "QUEUED" });

      await createExportRequestForUser(user, { moduleName: "LEADS", columns: ["name", "email"] });

      expect(jobQueueMocks.enqueueExportJob).toHaveBeenCalledTimes(1);
      const insertCall = dbMocks.execute.mock.calls[0];
      // Param order: id, tenantId, userId, moduleName, exportType, status, filters, columns, metadata, queuedAt.
      expect(insertCall[1][4]).toBe("CSV");
      expect(insertCall[1][5]).toBe("QUEUED");
    });

    it("needs approval when a flagged built-in field is in the file, even with no columns sent (SEC-5)", async () => {
      dbMocks.query
        .mockResolvedValueOnce([{ fieldKey: "Email" }]) // rules
        .mockResolvedValueOnce([]); // no custom fields
      dbMocks.execute.mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", status: "PENDING_APPROVAL" });

      await createExportRequestForUser(user, { moduleName: "LEADS", columns: [] });

      const insertCall = dbMocks.execute.mock.calls[0];
      expect(insertCall[1][5]).toBe("PENDING_APPROVAL");
      expect(JSON.parse(insertCall[1][8]).sensitiveColumns).toEqual(["Email"]);
      expect(jobQueueMocks.enqueueExportJob).not.toHaveBeenCalled();
    });

    it("needs approval when a flagged custom field is in the file", async () => {
      dbMocks.query
        .mockResolvedValueOnce([{ fieldKey: "dateOfBirth" }])
        .mockResolvedValueOnce([{ key: "dateOfBirth", label: "Date of birth" }]);
      dbMocks.execute.mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", status: "PENDING_APPROVAL" });

      await createExportRequestForUser(user, { moduleName: "LEADS" });

      expect(dbMocks.execute.mock.calls[0][1][5]).toBe("PENDING_APPROVAL");
    });

    it("queues when the flagged field is not in this export", async () => {
      dbMocks.query
        .mockResolvedValueOnce([{ fieldKey: "ssn" }])
        .mockResolvedValueOnce([]); // no custom field called ssn
      dbMocks.execute.mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", status: "QUEUED" });

      await createExportRequestForUser(user, { moduleName: "LEADS", columns: ["ssn"] });

      expect(dbMocks.execute.mock.calls[0][1][5]).toBe("QUEUED");
    });

    it("applies every REPORTS rule, since report columns vary", async () => {
      dbMocks.query.mockResolvedValueOnce([{ fieldKey: "phone" }]);
      dbMocks.execute.mockResolvedValue(1);
      dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", status: "PENDING_APPROVAL" });

      await createExportRequestForUser(user, { moduleName: "REPORTS", filters: { reportKind: "INBUILT", reportKey: "rep_performance" } });

      expect(dbMocks.execute.mock.calls[0][1][5]).toBe("PENDING_APPROVAL");
    });
  });
```
- [ ] Step 2: run `npx vitest run tests/exports-audit-logging.test.ts`. Expected failures: "even with no columns sent" gets `QUEUED`, because `columns: []` returns `[]` today. "custom field" gets `QUEUED`, because no columns are sent. "REPORTS" gets `QUEUED`.
- [ ] Step 3: implementation. In `src/lib/server/exports.ts` replace `sensitiveColumnsForExport` with:
```ts
// SEC-5: approval is decided from what the file will contain, not from the `columns` the browser
// sent -- fetchExportRows always writes every column, so `columns: []` used to skip approval.
const EXPORT_FIELD_KEYS: Record<Exclude<ExportModuleName, "REPORTS" | "FORMS">, string[]> = {
  LEADS: ["name", "email", "phone", "company", "status", "source", "ownerId", "score", "createdAt"],
  OPPORTUNITIES: ["title", "leadId", "opportunityTypeId", "stageId", "amount", "priority", "ownerId", "expectedCloseDate", "createdAt"],
  ACTIVITIES: ["typeId", "leadId", "opportunityId", "outcome", "notes", "dueAt", "completedAt", "slaStatus", "createdBy", "createdAt"],
  TASKS: ["title", "status", "priority", "ownerId", "leadId", "opportunityId", "dueAt", "completedAt", "createdAt"],
  PARTNERS: ["name", "email", "partnerOrganizationId", "status", "partnerLoginRole", "canAccessPayouts", "createdAt"],
  PAYOUTS: ["partnerOrganizationId", "partnerId", "status", "totalCommissionAmount", "isHeld", "holdReason", "createdAt"],
  AUDIT_LOGS: ["createdAt", "userId", "email", "action", "entityType", "entityId", "reviewStatus", "flagged", "flagReason", "legalHold"],
};

const normalizeFieldKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

export async function sensitiveColumnsForExport(tenantId: string, moduleName: ExportModuleName): Promise<string[]> {
  const rules = await query<{ fieldKey: string }>(
    `select "fieldKey" from "ExportSensitiveFieldRule" where "tenantId" = $1 and "moduleName" = $2`,
    [tenantId, moduleName],
  );
  if (!rules.length) return [];
  // A report or form-submission file's columns depend on the report/form, so every rule applies.
  if (moduleName === "REPORTS" || moduleName === "FORMS") return rules.map((rule) => rule.fieldKey);
  const emitted = new Set(EXPORT_FIELD_KEYS[moduleName].map(normalizeFieldKey));
  if (moduleName === "LEADS" || moduleName === "OPPORTUNITIES") {
    const customFields = await query<{ key: string; label: string }>(
      `select fd.key, fd.label from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
        where fd."tenantId" = $1 and od.name = $2 and fd."isCustom" = true and fd."isActive" = true and fd."deletedAt" is null`,
      [tenantId, moduleName === "LEADS" ? "lead" : "opportunity"],
    );
    for (const field of customFields) {
      emitted.add(normalizeFieldKey(field.key));
      emitted.add(normalizeFieldKey(field.label));
    }
  }
  return rules.map((rule) => rule.fieldKey).filter((key) => emitted.has(normalizeFieldKey(key)));
}
```
  In `createExportRequestForUser`, change `await sensitiveColumnsForExport(user.tenantId, moduleName, input.columns)` to `await sensitiveColumnsForExport(user.tenantId, moduleName)`.
  In `src/app/dashboard/settings/security/export-rules/page.tsx`:
  - line 74: description → `"Fields that make an export wait for an admin's approval before it runs. Leads and opportunities exports always include every built-in and custom field, so a rule here applies to every export of that data. A rule on Reports or Forms applies to every report or form export."`
  - line 77: Section description → `"Use the field's key as it appears in the field editor or the API (for example email, phone, dateOfBirth). Upper and lower case don't matter."`
- [ ] Step 4: run `npx vitest run tests/exports-audit-logging.test.ts tests/export-access.test.ts tests/report-schedules.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` (0 errors) and `npm run lint:crm`. Manual check: add a rule "Leads › email", go to Leads › Export › "All matching this view". The toast says "awaiting approval" and the request shows under My work › Approvals. Remove the rule and the next export queues straight away.

### Task A5-3: Lead updates change only the fields sent and read the row locked inside the transaction  (fixes: BE-17, leads)
> **Amended after owner decision 25:** last save wins, but only for the fields each person changed — no `expectedUpdatedAt`, no 409 `STALE_RECORD`, no "changed by someone else / Reload" UI.

**Why:** `updateLeadForTenant` reads the lead outside the transaction and then rewrites every column from that snapshot. A colleague's change made in between is silently undone, and the audit diff is computed against the old snapshot. We write only the fields in the request. We read the current row with `for update` inside the transaction, so the audit diff (and A5-12's rule score) compare against what is really there, and two saves of the same lead run one after the other. There is no conflict check: if two people change the same field, the later save wins (owner decision 25).

**Files:**
- Modify `src/lib/repositories/leads-postgres.ts`: `updateLeadForTenant` (`:634-692`).
- Modify `tests/leads-postgres.test.ts`: the `updateLeadForTenant audit logging` describe (`:246-312`) and the two update tests in the F03 describe (`:347-390`).

**Interfaces:**
- No new exports. `updateLeadForTenant(user, id, payload)` keeps its signature and return shape. It now writes only the lead columns present in the sanitized payload (plus `updatedAt`), and diffs the audit entry against the row read `for update` inside the transaction. All callers (edit form, inline status change, bulk edit, `/api/v1`, automations, imports) are unchanged and get the same rule.
- Not added (decision 25): no `expectedUpdatedAt`, no `StaleRecordError`, no 409.

- [ ] Step 1: failing tests.
  In `tests/leads-postgres.test.ts`, replace the body of `describe("updateLeadForTenant audit logging", …)` (`:246-312`) with:
```ts
describe("updateLeadForTenant audit logging and concurrent edits (BE-17, owner decision 25)", () => {
  const staleRow = {
    id: "lead-1", tenantId: "tenant-1", name: "Alpha", email: "a@x.com", phone: null,
    company: null, source: null, status: "NEW", ownerId: null, updatedAt: "2026-12-01T09:00:00.000Z",
  };
  const lockedRow = { ...staleRow, phone: "555-0000", status: "CONTACTED", updatedAt: "2026-12-01T10:00:00.000Z" };

  beforeEach(() => {
    queryMock.mockReset();
    queryOneMock.mockReset();
    executeMock.mockReset();
    queryMock.mockResolvedValue([]);
    executeMock.mockResolvedValue(undefined);
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Lead"')) return { ...lockedRow, status: "QUALIFIED", updatedAt: "2026-12-01T10:01:00.000Z" };
      if (text.includes("for update")) return lockedRow; // read inside the transaction
      if (text.includes('from "Lead"')) return staleRow; // read before the transaction
      return null;
    });
  });

  it("writes only the fields sent", async () => {
    const { updateLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    await updateLeadForTenant({ id: "user-1", tenantId: "tenant-1" }, "lead-1", { status: "QUALIFIED" });
    const updateCall = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Lead"'))!;
    const sql = String(updateCall[0]);
    expect(sql).toMatch(/status = \$1/);
    expect(sql).not.toMatch(/phone =|email =|name =|company =|source =|"ownerId" =/);
  });

  it("locks the row inside the transaction and diffs the audit entry against it", async () => {
    const { updateLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    await updateLeadForTenant({ id: "user-1", tenantId: "tenant-1" }, "lead-1", { status: "QUALIFIED" });
    expect(queryOneMock.mock.calls.some((call) => String(call[0]).includes("for update"))).toBe(true);
    const auditCall = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AuditLog"'))!;
    expect(auditCall[1][8]).toMatchObject({ status: { before: "CONTACTED", after: "QUALIFIED" } });
    expect(auditCall[1][8]).not.toHaveProperty("phone"); // B's newer phone is not reported as changed
  });

  it("last save wins for the field it sends, with no conflict check", async () => {
    const { updateLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    // The edit form was opened before the colleague's change (staleRow); the save still goes through.
    const result = await updateLeadForTenant({ id: "user-1", tenantId: "tenant-1" }, "lead-1", { status: "QUALIFIED" });
    expect(result?.status).toBe("QUALIFIED");
    expect(queryOneMock.mock.calls.some((call) => String(call[0]).startsWith('update "Lead"'))).toBe(true);
  });

  it("still writes an audit entry with a null diff for an empty update", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.startsWith('update "Lead"')) return lockedRow;
      if (text.includes('from "Lead"')) return lockedRow;
      return null;
    });
    const { updateLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    await updateLeadForTenant({ id: "user-1", tenantId: "tenant-1" }, "lead-1", {});
    const auditCall = executeMock.mock.calls.find((call) => String(call[0]).includes('insert into "AuditLog"'))!;
    expect(auditCall[1][8]).toBeNull();
  });

  it("returns null and writes no audit entry when the lead doesn't exist for this tenant", async () => {
    queryOneMock.mockResolvedValue(null);
    const { updateLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    const result = await updateLeadForTenant({ id: "user-1", tenantId: "tenant-1" }, "missing-lead", { status: "QUALIFIED" });
    expect(result).toBeNull();
    expect(executeMock.mock.calls.some((call) => String(call[0]).includes('insert into "AuditLog"'))).toBe(false);
  });
});
```
  In the F03 describe, change the last two assertions:
  - "does NOT overwrite a hidden field's real stored value…": replace `const [, values] = updateCall!; … expect(values[2]).toBe("555-1234");` with `expect(String(updateCall![0])).not.toMatch(/phone =/);`.
  - "silently drops a readonly field…": replace `const [, values] = updateCall!; expect(values[1]).toBe("a@x.com");` with `expect(String(updateCall![0])).not.toMatch(/email =/);`.

  (Index `[8]` on the audit `execute` call is the diff argument; the existing test at `:276` already relies on it.)
- [ ] Step 2: run `npx vitest run tests/leads-postgres.test.ts`. Expected failures: "writes only the fields sent" fails (the SQL sets every column), "locks the row inside the transaction" fails (no `for update`, and the diff reports the colleague's phone), and the two F03 assertions fail (`phone =` / `email =` are in the SQL). "Last save wins" may already pass today; it is there to stop a conflict check creeping back in.
- [ ] Step 3: implementation.
  In `src/lib/repositories/leads-postgres.ts` replace `updateLeadForTenant` (`:634-692`) with:
```ts
export async function updateLeadForTenant(user: TenantUser, id: string, payload: Record<string, unknown>) {
  // Visibility check (record scope) and the baseline for status validation; the values written
  // and audited come from the row locked inside the transaction below.
  const existing = await fetchRawLead(user, id);
  if (!existing) return null;

  // F03 fix: a field this user's permission template marks "readonly" or "hidden" is dropped
  // from the payload before it can influence the update -- silently, the same way a disabled
  // form field would never be submitted in the first place.
  const { sanitized } = sanitizeWritePayload(user, "leads", payload);
  // Tenant-configurable statuses (UI/UX plan decision 6): stored as the status key; an unknown
  // status is refused (LEAD_STATUS_UNKNOWN) unless it is the lead's current one.
  const status = sanitized.status !== undefined
    ? await resolveLeadStatusForWrite(user.tenantId, sanitized.status, existing.status)
    : undefined;

  // BE-17: only the fields this request sends are written, so a concurrent edit to another field
  // is never overwritten with a stale value. Two people changing the same field: the later save
  // wins (owner decision 25, no conflict refusal).
  const patch: Array<[string, unknown]> = [];
  if (sanitized.name !== undefined) patch.push(["name", sanitized.name]);
  if (sanitized.email !== undefined) patch.push(["email", sanitized.email || null]);
  if (sanitized.phone !== undefined) patch.push(["phone", sanitized.phone || null]);
  if (sanitized.company !== undefined) patch.push(["company", sanitized.company || null]);
  if (sanitized.source !== undefined) patch.push(["source", sanitized.source || null]);
  if (status) patch.push(["status", status]);
  if (sanitized.ownerId !== undefined) patch.push(['"ownerId"', sanitized.ownerId || null]);

  // WP08 (F13): atomic core -- the update, its mandatory audit row, and durable WebhookOutbox
  // rows commit together or none do (same reasoning as createLeadForTenant's atomic core above).
  const rawUpdated = await withTransaction(user as any, async (client) => {
    const where = buildLeadWhere(user, null);
    const lockValues = where.values.concat([id]);
    const locked = await queryOne<any>(`select ${LEAD_COLUMNS} from "Lead" ${where.sql} and id = $${lockValues.length} for update`, lockValues, client);
    if (!locked) return null;
    const before = { ...(await withLeadCustomFields(user.tenantId, locked, client)), assignedUserId: locked.ownerId ?? null, predictiveScore: existing.predictiveScore, pendingNbaCount: existing.pendingNbaCount };

    const values: unknown[] = [];
    const sets = patch.map(([column, value]) => {
      values.push(value);
      return `${column} = $${values.length}`;
    });
    values.push(new Date().toISOString());
    sets.push(`"updatedAt" = $${values.length}`);
    values.push(id);
    const idParam = values.length;
    let tenantSql = '"tenantId" is null';
    if (user.tenantId) {
      values.push(user.tenantId);
      tenantSql = `"tenantId" = $${values.length}`;
    }
    const lead = await queryOne<any>(
      `update "Lead" set ${sets.join(", ")} where ${tenantSql} and id = $${idParam} returning ${LEAD_COLUMNS}`,
      values,
      client,
    );
    if (!lead) return null;
    if (user.tenantId) await saveCustomFieldValues(user.tenantId, "LEAD", id, null, leadCustomFieldInput(user, payload), client);
    const leadWithFields = await withLeadCustomFields(user.tenantId, lead, client);
    // Raw (unmasked) shape for the audit trail and internal system consumers (automations,
    // webhooks, marketplace events, NBA refresh) -- masking is a policy for what the ACTING
    // user's own API response shows, not for what the record actually contains internally.
    const updated = { ...leadWithFields, assignedUserId: lead.ownerId ?? null, predictiveScore: existing.predictiveScore, pendingNbaCount: existing.pendingNbaCount };
    const diff = fieldDiff(before, updated);
    await createAuditLog(user, "UPDATE", "LEAD", updated.id, before, updated, Object.keys(diff).length ? diff : null, client);
    await enqueueWebhookEvent(user.tenantId, "LEAD_UPDATED", updated, client);
    return updated;
  });
  if (!rawUpdated) return null;
  await runAutomationsForEvent(user, "LEAD_UPDATED", "LEAD", rawUpdated.id, rawUpdated).catch(() => undefined);
  await enqueueAppEvent(user.tenantId, "LEAD_UPDATED", rawUpdated).catch(() => undefined);
  await refreshNextBestActionsForRecord(user, "LEAD", rawUpdated.id);
  await invalidateReportRollupsForTenant(user.tenantId).catch(() => undefined);
  return maskLead(user, rawUpdated);
}
```
  Note: `fieldDiff` (`:271-285`) compares only name/email/phone/company/source/status/ownerId and custom fields, so `updatedAt` never shows up in the diff. In the test with an empty update, the locked row and the returned row are the same, so the diff is null.
- [ ] Step 4: run `npx vitest run tests/leads-postgres.test.ts tests/leads-crud.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. Check the other callers still compile and pass: `/usr/bin/grep -rn "updateLeadForTenant(" src`. Then run `npx vitest run` on any test file that grep lists. Real-DB check (local DB only): `npx tsx scripts/session-revocation-smoke.ts` still passes (sanity of DB access). Manual check with two browser profiles on the same lead: profile A changes Status in the list, profile B changes Phone in the edit form (after A5-5). Both values survive. The audit log shows each person's change only. Then both change Phone: the later save's value stays, with no error (decision 25).

### Task A5-4: Opportunity updates change only the fields sent and read the row locked inside the transaction  (fixes: BE-17, opportunities)
> **Amended after owner decision 25:** last save wins, but only for the fields each person changed — no `expectedUpdatedAt`, no 409 `STALE_RECORD`, no "changed by someone else / Reload" UI.

**Why:** Same bug as leads. Opportunities also suffer from two managers moving a stage at once: the stage history row uses the old stage from the stale read, so the history no longer matches what happened. Reading the row `for update` inside the transaction serialises the two moves and records each from the stage it really left. No conflict refusal (decision 25): the later move wins.

**Files:**
- Modify `src/lib/repositories/opportunities-postgres.ts`: `updateOpportunityForTenant` (`:634-679`, up to and including `await createAuditLog(...)`).
- Modify `tests/opportunities-postgres.test.ts`: the `withTransaction` mock (`:18-24`), the describe `updateOpportunityForTenant audit logging and stage history` (`:349-421`) and the two F03 update tests (`:470-492`).

**Interfaces:**
- No new exports. `updateOpportunityForTenant(user, id, payload)` keeps its signature. No `expectedUpdatedAt` (decision 25). The stage-change automations and webhooks after the transaction now compare against the **locked** stage, not the stale one.

- [ ] Step 1: failing test. In `tests/opportunities-postgres.test.ts`:
  1. Replace the `vi.mock("@/lib/db/transaction", …)` factory (`:18-24`) with one that answers the lock read with the "before" row:
```ts
const LOCKED_OPPORTUNITY = {
  id: "opp-1", tenantId: "tenant-1", leadId: "lead-1", opportunityTypeId: "type-1",
  stageId: "stage-old", title: "Deal", amount: 1000, priority: "MEDIUM", tags: [], updatedAt: "2026-12-01T10:00:00.000Z",
};
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (_ctx, fn) => {
    const tx = {
      query: vi.fn(async (sql: string) => (String(sql).includes("for update")
        ? { rows: [LOCKED_OPPORTUNITY] }
        : { rows: [{ id: "opp-1", stageId: "stage-new" }] })),
    };
    lastTxQueryMock = tx.query;
    return fn(tx);
  }),
}));
```
  (`vi.mock` factories are hoisted. If vitest complains that `LOCKED_OPPORTUNITY` is used before it is defined, wrap it in `vi.hoisted(() => ({ … }))`, as `dbMocks` is in `tests/exports-audit-logging.test.ts`.)
  2. Add these tests to the `updateOpportunityForTenant audit logging and stage history` describe:
```ts
  it("writes only the fields sent and locks the row first (BE-17)", async () => {
    const { updateOpportunityForTenant } = await import("@/lib/repositories/opportunities-postgres");
    await updateOpportunityForTenant({ id: "user-1", tenantId: "tenant-1" }, "opp-1", { stageId: "stage-new" });
    const calls = lastTxQueryMock!.mock.calls.map((call) => String(call[0]));
    const lockIndex = calls.findIndex((sql) => sql.includes("for update"));
    const updateIndex = calls.findIndex((sql) => sql.startsWith('update "Opportunity"'));
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(updateIndex).toBeGreaterThan(lockIndex);
    expect(calls[updateIndex]).toMatch(/"stageId" = \$/);
    expect(calls[updateIndex]).not.toMatch(/title =|amount =|priority =|"expectedCloseDate" =|"opportunityTypeId" =/);
  });

  it("records stage history from the locked stage, not the earlier read", async () => {
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes('from "TenantFeature"')) return null;
      if (text.includes('from "Opportunity"')) return { ...LOCKED_OPPORTUNITY, stageId: "stage-older" }; // stale read
      return null;
    });
    const { updateOpportunityForTenant } = await import("@/lib/repositories/opportunities-postgres");
    await updateOpportunityForTenant({ id: "user-1", tenantId: "tenant-1" }, "opp-1", { stageId: "stage-new" });
    const history = lastTxQueryMock!.mock.calls.find((call) => String(call[0]).includes('insert into "OpportunityStageHistory"'))!;
    expect(history[1]).toEqual(expect.arrayContaining(["stage-old", "stage-new"]));
    expect(history[1]).not.toContain("stage-older");
  });
```
  3. The existing "does not insert an OpportunityStageHistory row when the stage is unchanged" test uses `mockImplementationOnce` with one `tx.query` answer for every query. That still works: the lock read returns `stageId: "stage-old"`, and so does the update.
  4. F03 tests. In "does NOT overwrite a hidden field's real stored value…", replace `const values = updateCall![1]; expect(values[2]).toBe(1000);` with `expect(String(updateCall![0])).not.toMatch(/amount =/);`. In "silently drops a readonly field…", replace `const values = updateCall![1]; expect(values[1]).toBe("Deal");` with `expect(String(updateCall![0])).not.toMatch(/title =/);`.
- [ ] Step 2: run `npx vitest run tests/opportunities-postgres.test.ts`. Expected failures: "writes only the fields sent" fails (there is no `for update`, and the update sets every column), and the stage-history test gets `stage-older`.
- [ ] Step 3: implementation. In `src/lib/repositories/opportunities-postgres.ts` replace the start of `updateOpportunityForTenant`, from the function line through `const diff = …; await createAuditLog(…);`, with:
```ts
export async function updateOpportunityForTenant(user: TenantUser, id: string, payload: Record<string, unknown>) {
  await assertFeatureEnabled(user.tenantId, "opportunityEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const existing = await fetchRawOpportunity(user, id);
  if (!existing) return null;
  // F03 fix: drop any field this user's permission template marks "readonly"/"hidden" for this
  // opportunity's type before it can influence the update (see field-permissions.ts).
  const { sanitized } = sanitizeWritePayload(user, "opportunities", payload, (payload.opportunityTypeId as string | undefined) ?? existing.opportunityTypeId);
  // BE-17: only the fields this request sends are written; the later save wins (decision 25).
  const patch: Array<[string, unknown]> = [];
  if (sanitized.stageId !== undefined) patch.push(['"stageId"', sanitized.stageId]);
  if (sanitized.title !== undefined) patch.push(["title", sanitized.title]);
  if (sanitized.amount !== undefined) patch.push(["amount", sanitized.amount]);
  if (sanitized.expectedCloseDate !== undefined) patch.push(['"expectedCloseDate"', sanitized.expectedCloseDate]);
  if (sanitized.priority !== undefined) patch.push(["priority", sanitized.priority]);
  if (sanitized.opportunityTypeId !== undefined) patch.push(['"opportunityTypeId"', sanitized.opportunityTypeId]);
  const where = buildWhere(user, null);
  let before: any = null;
  let updated: any = null;
  await withTransaction(transactionContext(user), async (tx) => {
    // The row as it is now, locked until commit: the stage history and the audit diff compare
    // against this, not against the read above (BE-17).
    const lockValues = [...where.values, id];
    const lockedRow = (await tx.query(`select ${OPPORTUNITY_COLUMNS} from "Opportunity" ${where.sql} and id = $${lockValues.length} for update`, lockValues)).rows[0];
    if (!lockedRow) return;
    before = user.tenantId ? await withOpportunityCustomFields(user.tenantId, lockedRow, tx) : lockedRow;

    const values: unknown[] = [...where.values];
    const sets = patch.map(([column, value]) => {
      values.push(value);
      return `${column} = $${values.length}`;
    });
    values.push(new Date().toISOString());
    sets.push(`"updatedAt" = $${values.length}`);
    values.push(id);
    const result = await tx.query(
      `update "Opportunity" set ${sets.join(", ")} ${where.sql} and id = $${values.length} returning ${OPPORTUNITY_COLUMNS}`,
      values,
    );
    updated = result.rows[0] ?? null;
    if (updated && user.tenantId) {
      // Saved against the opportunity's type after this change (its type-specific fields).
      await saveCustomFieldValues(user.tenantId, "OPPORTUNITY", updated.id, updated.opportunityTypeId, opportunityCustomFieldInput(user, payload, updated.opportunityTypeId), tx);
      updated = await withOpportunityCustomFields(user.tenantId, updated, tx);
    }
    if (updated?.stageId && before.stageId !== updated.stageId) {
      // The reason given when moving to Won or Lost (UI/UX plan §11.4) is kept on the stage history.
      const note = typeof payload.stageChangeNote === "string" && payload.stageChangeNote.trim() ? payload.stageChangeNote.trim().slice(0, 1000) : null;
      await tx.query(
        'insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", notes) values ($1, $2, $3, $4, $5, $6, $7)',
        [randomUUID(), user.tenantId, updated.id, before.stageId, updated.stageId, user.id, note],
      );
    }
  });
  if (!updated) return null;
  const diff = fieldDiff(before, updated);
  await createAuditLog(user, "UPDATE", updated.id, before, updated, Object.keys(diff).length ? diff : null);
```
  In the rest of the function (the `STAGE_CHANGED` block, `:651-670`), replace every `existing.stageId` with `before.stageId`, in four places: the `if`, the `select` array, `fromStageId` and `fromStageName`.
  `buildWhere(user, null)` already starts with `where` and numbers its placeholders from `$1` (the old code shifted them because it put its own values first). Here `where.values` come first, so no shifting is needed. If `shiftSqlPlaceholders` has no other callers after this change, delete it (`/usr/bin/grep -n "shiftSqlPlaceholders" src/lib/repositories/opportunities-postgres.ts`).
- [ ] Step 4: run `npx vitest run tests/opportunities-postgres.test.ts tests/opportunity-update-response.test.ts tests/opportunity-type-program-link.test.ts`. Expected: all pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. Manual check: drag an opportunity between stages in two tabs at nearly the same time. Stage history shows two moves (A: X→Y, then B: Y→Z), not two moves from X.

### Task A5-5: The record edit form sends only what changed  (fixes: BE-17, UI side)
> **Amended after owner decision 25:** the edit form sends only the fields the person changed; no `expectedUpdatedAt`, no 409 handling, no "Reload latest version" button, and the lead/opportunity form and dialog files are no longer touched.

**Why:** The Edit Lead and Edit Opportunity dialogs PATCH every field on the form (`src/components/common/DynamicFormRenderer.tsx:166-181`). So even with A5-3/A5-4 writing only the fields sent, a save from a form opened earlier would rewrite fields the person never touched with the values they had when the form opened. The form must send only the fields that differ from what it loaded. With owner decision 25 that is the whole fix: if two people change the same field, the later save wins, and nobody is told.

Inline edits already send one field: lead status (`src/app/dashboard/leads/[id]/page.tsx:152`, `leads/page.tsx:193`) and opportunity stage (`opportunities/[id]/page.tsx:153`, `opportunities/page.tsx:245`, `components/views/view-row-actions.tsx:464`). They stay as they are.

**Files** (read 2026-12-03):
- Create `src/components/common/record-save-payload.ts`.
- Modify `src/components/common/DynamicFormRenderer.tsx`: one import, and the payload block in `onSubmit` (`:166-181`). The baseline it compares against already exists (`baseline` ref, `:117`, reset on load at `:120-128`) and already moves forward after a successful save (`:190`), so a second save from the same open form sends only what changed since the first.
- Create `tests/record-save-payload.test.ts`.

**Interfaces:**
- Produces: `export function buildRecordSavePayload(input: { fields: Array<{ key: string; isCustom?: boolean }>; values: Record<string, unknown>; baseline: Record<string, unknown>; objectName?: string | null; recordId?: string | null }): Record<string, unknown>`; `export const PARTIAL_SAVE_OBJECTS: Set<string>` (`"lead"`, `"opportunity"`).
- Consumes: A5-3/A5-4 (the server writes only the keys it receives). No `expectedUpdatedAt`, no 409 handling (decision 25).

- [ ] Step 1: failing test. Create `tests/record-save-payload.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { buildRecordSavePayload } from "@/components/common/record-save-payload";

const fields = [{ key: "name" }, { key: "phone" }, { key: "status" }, { key: "dateOfBirth", isCustom: true }, { key: "program", isCustom: true }];
const baseline = { name: "Asha", phone: "", status: "NEW", dateOfBirth: "2001-01-01", program: "MBA" };

describe("buildRecordSavePayload (BE-17, owner decision 25)", () => {
  it("sends only the changed fields when editing a lead", () => {
    const payload = buildRecordSavePayload({
      fields, baseline, objectName: "lead", recordId: "lead-1",
      values: { ...baseline, phone: "98450 00000", program: "MBA" },
    });
    expect(payload).toEqual({ phone: "98450 00000" });
  });

  it("puts changed custom fields under data", () => {
    const payload = buildRecordSavePayload({ fields, baseline, objectName: "opportunity", recordId: "opp-1", values: { ...baseline, program: "MSc" } });
    expect(payload).toEqual({ data: { program: "MSc" } });
  });

  it("sends an empty payload when nothing changed, and never a version field", () => {
    const payload = buildRecordSavePayload({ fields, baseline, objectName: "Lead", recordId: "lead-1", values: { ...baseline } });
    expect(payload).toEqual({});
    expect(payload).not.toHaveProperty("expectedUpdatedAt");
  });

  it("sends every field when creating, and for other objects", () => {
    const create = buildRecordSavePayload({ fields, baseline, objectName: "lead", recordId: null, values: { ...baseline } });
    expect(Object.keys(create).sort()).toEqual(["data", "name", "phone", "status"]);
    const activity = buildRecordSavePayload({ fields, baseline, objectName: "activity", recordId: "act-1", values: { ...baseline } });
    expect(Object.keys(activity).sort()).toEqual(["data", "name", "phone", "status"]);
  });
});
```
- [ ] Step 2: run `npx vitest run tests/record-save-payload.test.ts`. Expected failure: `Cannot find module '@/components/common/record-save-payload'`.
- [ ] Step 3: implementation.
  Create `src/components/common/record-save-payload.ts`:
```ts
// BE-17 / owner decision 25: an edit of a lead or opportunity sends only the fields the person
// changed, so saving never writes back values a colleague has changed since the form opened. If
// two people change the same field, the later save wins (no conflict check). Other objects
// (activities, tasks) keep sending the whole form, as their PATCH endpoints expect, and so does
// creating a record.
export const PARTIAL_SAVE_OBJECTS = new Set(["lead", "opportunity"]);

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

export function buildRecordSavePayload(input: {
  fields: Array<{ key: string; isCustom?: boolean }>;
  values: Record<string, unknown>;
  baseline: Record<string, unknown>;
  objectName?: string | null;
  recordId?: string | null;
}): Record<string, unknown> {
  const partial = !!input.recordId && PARTIAL_SAVE_OBJECTS.has(String(input.objectName ?? "").toLowerCase());
  const payload: Record<string, unknown> = {};
  const data: Record<string, unknown> = {};
  for (const field of input.fields) {
    if (partial && same(input.values[field.key], input.baseline[field.key])) continue;
    if (field.isCustom) data[field.key] = input.values[field.key];
    else payload[field.key] = input.values[field.key];
  }
  if (Object.keys(data).length > 0) payload.data = data;
  return payload;
}
```
  In `src/components/common/DynamicFormRenderer.tsx`:
  1. Add `import { buildRecordSavePayload } from '@/components/common/record-save-payload';` with the other imports.
  2. In `onSubmit`, replace lines 166-181 (from `// Split into core and hybrid data` up to and including `if (Object.keys(hybridData).length > 0) { payload.data = hybridData; }`) with:
```ts
            // BE-17 / decision 25: editing a lead or opportunity sends only what changed since the
            // form loaded (or since its last save); creating, and other objects, send the whole form.
            const unchangedPhone = !!initialData?.id && values.phone === initialData.phone;
            const payload: any = buildRecordSavePayload({
                fields: metadata.fields,
                values,
                baseline: baseline.current,
                objectName: name,
                recordId: initialData?.id ?? null,
            });
            // Kept from the old loop: an edit never re-sends an unchanged phone (it may be masked).
            if (unchangedPhone) delete payload.phone;
```
  Nothing else in the renderer changes: the error line, the draft handling and `baseline.current = values` after a save (`:190`) stay as they are. `lead-form.tsx`, `edit-lead-dialog.tsx`, `opportunity-form.tsx`, `edit-opportunity-dialog.tsx` and `src/lib/api.ts` are not touched.
- [ ] Step 4: run `npx vitest run tests/record-save-payload.test.ts`. Expected: pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .`, `npm run lint:crm` and `npm run test`. Then a manual check with two browser profiles in the same workspace:
  1. A opens Edit Lead on lead X. B changes X's status from the leads list. A changes Phone and saves → saved, no error. X has A's phone **and** B's status; the audit log has two entries, each with only its own field.
  2. A opens Edit Lead, B changes Phone to one value, A changes Phone to another and saves later → A's phone stays (last save wins, decision 25), no message.
  3. A opens Edit Lead and saves without changes → succeeds; the request body is `{}` (browser dev tools) and the audit entry has no field changes.
  4. Edit Opportunity: change only Amount while someone else moves the stage → the stage move survives.
  5. Create Lead and Create Opportunity still send all fields. Edit Activity is unchanged (whole form).

### Task A5-6: Remove the personal currency override  (fixes: UX-63)
**Why:** A person who picks "USD" in My account sees a ₹5,00,000 fee shown as "$500,000". The symbol changes but the amount is not converted, so the numbers are simply wrong. Amounts must always show in the workspace currency, which is the currency they are stored in. The workspace currency setting stays.

**Files:**
- Modify `src/providers/general-settings-provider.tsx` (`:24-30`).
- Modify `src/components/account/personal-preferences.tsx`: `CURRENCIES` (`:60-66`), `Prefs`/`EMPTY` (`:68-78`), the loader (`:96-97`), the reset dialog text (`:139-148`), the "Time zone and currency" section (`:210-233`).
- Modify `src/lib/repositories/user-preferences-postgres.ts` (`:15`, `:56-65`).
- Modify `src/app/dashboard/settings/workspace/page.tsx` (`:96`, the Regional settings description).
- Modify `tests/user-preferences-postgres.test.ts` (add one test).

**Interfaces:**
- `UserPreferences` loses `currencyOverride`. `updateUserPreferencesForTenant` drops any `currencyOverride` it receives **and** removes one already stored, so old values are cleaned up the next time the person saves any preference. `GET /api/settings/personalization` keeps returning whatever is stored until then. The provider ignores it.
- Display: `saveDisplaySettings({ currency })` always receives the workspace currency.

- [ ] Step 1: failing test. Add to the `updateUserPreferencesForTenant` describe in `tests/user-preferences-postgres.test.ts`:
```ts
  it("ignores and clears a personal currency override (UX-63: amounts always use the workspace currency)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ preferences: { density: "compact", currencyOverride: "USD" } })
      .mockResolvedValueOnce({ preferences: { density: "compact" } });

    await updateUserPreferencesForTenant(user, { currencyOverride: "EUR" } as any);

    const updateCall = dbMocks.queryOne.mock.calls[1];
    expect(updateCall[1][0]).toEqual({ density: "compact" });
  });
```
- [ ] Step 2: run `npx vitest run tests/user-preferences-postgres.test.ts`. Expected failure: the written preferences contain `currencyOverride: "EUR"`.
- [ ] Step 3: implementation.
  `src/lib/repositories/user-preferences-postgres.ts`: delete the `currencyOverride?: string | null;` line from `UserPreferences`. In `updateUserPreferencesForTenant` replace `const next = deepMerge(current, patch);` with:
```ts
  const next: Record<string, unknown> = deepMerge(current, patch);
  // UX-63: there is no personal currency any more (it relabelled amounts without converting
  // them). Ignore one sent by an old client and drop one stored before.
  delete next.currencyOverride;
```
  and pass `next` as before (if needed, cast with `as UserPreferences` where it is returned).
  `src/providers/general-settings-provider.tsx`: change `currency: personalization?.currencyOverride || tenantSettings.currency,` to `currency: tenantSettings.currency,`. Update the comment above `Promise.all` to say only the time zone can be overridden.
  `src/components/account/personal-preferences.tsx`:
  - delete the `CURRENCIES` constant;
  - remove `currencyOverride` from `Prefs`, `EMPTY` and the loader;
  - reset dialog description → `"Your landing page, pinned items, density, time zone, notification choices, and the column, view and layout choices you made in each list go back to the workspace defaults."` Keep `currencyOverride: null` in the reset PATCH body; the server now ignores it anyway;
  - Section: title `"Time zone"`, description `"Your workspace's time zone applies unless you choose your own here. Amounts always show in the workspace's currency."`. Keep only the time-zone `Select` (drop the `md:grid-cols-2` grid wrapper or leave one column; follow 27_UI_DESIGN_STANDARD.md split-section layout).
  `src/app/dashboard/settings/workspace/page.tsx:96` description → `<>Everyone sees amounts in this currency. People can choose their own time zone in <Link href="/dashboard/account/preferences" className="text-primary hover:underline">My account</Link>. Dates show as dd/MM/yyyy.</>`
- [ ] Step 4: run `npx vitest run tests/user-preferences-postgres.test.ts`. Expected: pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. `/usr/bin/grep -rn "currencyOverride" src` should find only the reset body in `personal-preferences.tsx` and the `delete` line. Manual check:
  - With a user whose stored preference is USD, sign in. An opportunity of ₹5,00,000 shows "₹5,00,000" in the list, the record, the dashboard and the reports.
  - My account › Preferences shows Time zone only.
  - Workspace profile currency set to INR shows ₹ amounts with Indian grouping.

### Task A5-7: Remove the "Language" picker and the "Enforce Audit Logging" switch  (fixes: ADM-7 (Hindi), ADM-6 (audit-logging half))

> **Coordinator note (read first):** the "Enforce Audit Logging" switch and the rest of the platform security-policy switches are removed by **A1-7**, which owns that page. In this task do **only the workspace Language part** and skip every security-policies step.
**Why:** Workspace › Language offers "Hindi", but the app has no translations, so choosing it changes nothing. Platform › Security policies › "Enforce Audit Logging" saves a flag nothing reads; audit logging always runs. Both look like working settings and are not. The IP-restriction switch in the same card belongs to another planner. Leave it, and coordinate the card text (see Risks).

**Files:**
- Modify `src/app/dashboard/settings/workspace/page.tsx`: `WorkspaceSettings`/`LANGUAGES`/`EMPTY` (`:17-32`), loader (`:46-53`), the Language field (`:113-119`).
- Modify `src/lib/repositories/admin-modules-postgres.ts` (`:303`, `:332`): the stored language is always `"en"`.
- Modify `src/app/platform-admin/security-policies/page.tsx` (`:381-399`).
- Modify `src/lib/server/security-policy.ts` (`:127`): `enforceAuditLogging` is no longer editable.
- Modify `tests/security-policy.test.ts` (add one test).

**Interfaces:**
- `GET /api/settings/general` still returns `language`, always `"en"`. `PATCH` ignores the `language` input. The `TenantConfig.featureFlags.generalSettings.language` key stays for compatibility.
- `updateSecurityPolicy` ignores `enforceAuditLogging`. The DB column stays, with its default `true`.

- [ ] Step 1: failing test. Add to the `updateSecurityPolicy` describe in `tests/security-policy.test.ts`:
```ts
  it("ignores enforceAuditLogging -- audit logging always runs, so the switch was removed (ADM-6)", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" })
      .mockResolvedValueOnce({ id: "policy-1", tenantId: "tenant-a" });
    await updateSecurityPolicy("tenant-a", { enforceAuditLogging: false });
    expect(dbMocks.queryOne.mock.calls.some((call) => String(call[0]).includes('"enforceAuditLogging" ='))).toBe(false);
  });
```
- [ ] Step 2: run `npx vitest run tests/security-policy.test.ts`. Expected failure: an update call contains `"enforceAuditLogging" = $1`.
- [ ] Step 3: implementation.
  - `src/lib/server/security-policy.ts`: remove `"enforceAuditLogging"` from `EDITABLE_FIELDS`. Add a comment above the list: `// enforceAuditLogging is not editable: audit logging always runs (ADM-6); the column is kept.`
  - `src/app/platform-admin/security-policies/page.tsx`: delete the `<PolicySwitch label="Enforce Audit Logging" … />` element (`:387-392`). Change the card's `CardTitle` to `"IP restrictions"` and its `CardDescription` to `"Saved, but not yet enforced -- there's no IP-allowlist mechanism yet for this to gate."` Leave `enforceAuditLogging` in the page's `SecurityPolicy` type (`:41`), because the API still returns it. **If the IP-restrictions planner removes that switch in the same release, delete this whole card instead.**
  - `src/app/dashboard/settings/workspace/page.tsx`: remove `language` from `WorkspaceSettings`, `EMPTY` and the loader. Delete the `LANGUAGES` constant and the Language `<div>` (`:113-119`). The `grid gap-4 md:grid-cols-2` now has two fields (time zone, currency); keep it. Add one line under the grid: `<p className="text-sm text-muted-foreground">The app is in English.</p>`. (Optional. Leave it out if 27_UI_DESIGN_STANDARD.md discourages filler text.)
  - `src/lib/repositories/admin-modules-postgres.ts`: in `getGeneralSettingsFromFeatureFlags` set `language: "en",`. In `updateGeneralSettingsForTenant` set `language: "en",` (replacing `String(input.language ?? "en")`). Add a comment: `// No translations exist yet (ADM-7); English only until they do.`
- [ ] Step 4: run `npx vitest run tests/security-policy.test.ts tests/settings-check.test.ts`. Expected: pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. Manual check:
  - Settings › Workspace › Workspace profile shows Company name, Time zone and Currency, with no Language. Saving still works.
  - A workspace that had "hi" stored now reads "en", and nothing else changes.
  - Platform admin › Security policies shows no "Enforce Audit Logging" switch. Saving a policy still works.

### Task A5-8: One source of truth for modules that are not built or are switched off platform-wide  (fixes: ADM-8, PA-4 (unbuilt part); groundwork for A5-9 and A5-11)
**Why:** "Not built" today is a private set inside module health (`module-health.ts:51`). Everything else treats Counseling, Quality Management and DevOps & Ops as real modules: tenants can request them, and "no row" counts as enabled. We need one list that every gate reads. The same mechanism carries the platform switch for model scoring (A5-11): `PREDICTIVE_SCORING` is "switched off platform-wide" while `MODEL_SCORING_ENABLED` is not `true`.

**Files:**
- Create `src/lib/module-availability.ts` (shared by browser and server; no server imports).
- Create `src/lib/server/platform-modules.ts` (server only; reads env).
- Modify `src/lib/server/module-entitlements.ts`: `getTenantModuleEntitlements` (`:23-42`), `isModuleEnabledForTenant` (`:44-52`), `assertModuleEnabled` (`:59-67`), `getEffectiveModuleStates` (`:83-110`), `setTenantModuleStatus` (`:131-157`).
- Modify `src/lib/server/module-access.ts`: `listModulesForTenantAdmin` (`:19-40`).
- Modify `src/lib/server/module-health.ts` (`:50-51`, `:258`).
- Modify `src/lib/repositories/auth-admin-postgres.ts` (`:294-303`, and the returned object `:325-358`).
- Modify `src/components/auth/feature-gate.tsx` (`:79-84`).
- Modify `src/lib/server/http.ts` (`serverError`: one branch).
- Create `tests/module-availability.test.ts`. Modify `tests/module-entitlements.test.ts` (add tests).

**Interfaces (produced):**
```ts
// src/lib/module-availability.ts
export const NOT_BUILT_MODULE_KEYS: readonly ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"];
export const OFF_BY_DEFAULT_MODULE_KEYS: readonly ["VOICE_BOT"];
export const MODEL_SCORING_MODULE_KEY = "PREDICTIVE_SCORING";
export type ModuleAvailability = "AVAILABLE" | "NOT_BUILT" | "PLATFORM_OFF";
export function moduleAvailability(key: string, options: { modelScoringEnabled: boolean }): ModuleAvailability;
export function isModuleOnByDefault(key: string): boolean;
export function isModuleShownToTenant(key: string, status: string, availability: ModuleAvailability): boolean;
export const MODULE_AVAILABILITY_NOTES: Record<"NOT_BUILT" | "PLATFORM_OFF", string>;

// src/lib/server/platform-modules.ts
export function isModelScoringEnabled(): boolean;             // process.env.MODEL_SCORING_ENABLED === "true"
export function platformModuleAvailability(key: string): ModuleAvailability;
export function platformUnavailableModules(): Record<string, Exclude<ModuleAvailability, "AVAILABLE">>;
```
- `getTenantModuleEntitlements` rows gain `availability: ModuleAvailability`.
- The signed-in user object (`getCurrentUserById`) gains `moduleAvailability: Record<string, "NOT_BUILT" | "PLATFORM_OFF">`. `moduleEntitlements[key]` reads `"DISABLED"` for those keys.
- `setTenantModuleStatus` throws `Error("MODULE_NOT_AVAILABLE")` when asked to set ENABLED or TRIAL on a NOT_BUILT module. `serverError` maps that to 400 "This module isn't built yet, so it can't be switched on." Setting DISABLED or SUSPENDED is still allowed, so platform admins can clean up.
- PLATFORM_OFF modules can still have their stored entitlement changed. The change takes effect when the platform switch is turned on.

- [ ] Step 1: failing tests. Create `tests/module-availability.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isModuleOnByDefault, isModuleShownToTenant, moduleAvailability } from "@/lib/module-availability";

const entitlementRows = vi.hoisted(() => ({ rows: [] as any[] }));
vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: vi.fn(async () => null), execute: vi.fn() }));
vi.mock("@/lib/server/module-entitlements", () => ({
  getTenantModuleEntitlements: vi.fn(async () => entitlementRows.rows),
  setTenantModuleStatus: vi.fn(),
}));

describe("module availability (ADM-8, PA-4)", () => {
  it("marks the three unbuilt catalogue modules NOT_BUILT", () => {
    for (const key of ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"]) {
      expect(moduleAvailability(key, { modelScoringEnabled: true })).toBe("NOT_BUILT");
    }
    expect(moduleAvailability("LEADS", { modelScoringEnabled: false })).toBe("AVAILABLE");
  });

  it("switches Predictive Scoring off platform-wide unless model scoring is on", () => {
    expect(moduleAvailability("PREDICTIVE_SCORING", { modelScoringEnabled: false })).toBe("PLATFORM_OFF");
    expect(moduleAvailability("PREDICTIVE_SCORING", { modelScoringEnabled: true })).toBe("AVAILABLE");
  });

  it("starts unbuilt modules and Voice bots off for new workspaces", () => {
    expect(isModuleOnByDefault("COUNSELING")).toBe(false);
    expect(isModuleOnByDefault("VOICE_BOT")).toBe(false);
    expect(isModuleOnByDefault("TELEPHONY")).toBe(true);
  });

  it("shows tenants only modules they can have", () => {
    expect(isModuleShownToTenant("COUNSELING", "DISABLED", "NOT_BUILT")).toBe(false);
    expect(isModuleShownToTenant("PREDICTIVE_SCORING", "ENABLED", "PLATFORM_OFF")).toBe(false);
    expect(isModuleShownToTenant("VOICE_BOT", "DISABLED", "AVAILABLE")).toBe(false);
    expect(isModuleShownToTenant("VOICE_BOT", "ENABLED", "AVAILABLE")).toBe(true);
    expect(isModuleShownToTenant("MARKETING", "DISABLED", "AVAILABLE")).toBe(true);
  });
});

describe("listModulesForTenantAdmin / requestModuleAccess", () => {
  const row = (key: string, status: string, availability: string) => ({ key, name: key, description: null, category: "X", isCore: false, status, availability, trialEndsAt: null });
  beforeEach(() => {
    entitlementRows.rows = [
      row("MARKETING", "DISABLED", "AVAILABLE"),
      row("COUNSELING", "ENABLED", "NOT_BUILT"),
      row("VOICE_BOT", "DISABLED", "AVAILABLE"),
      row("PREDICTIVE_SCORING", "ENABLED", "PLATFORM_OFF"),
    ];
  });

  it("lists only modules the workspace can have", async () => {
    const { listModulesForTenantAdmin } = await import("@/lib/server/module-access");
    const keys = (await listModulesForTenantAdmin({ id: "u", tenantId: "t" })).map((module) => module.key);
    expect(keys).toEqual(["MARKETING"]);
  });

  it("refuses a request for an unbuilt module", async () => {
    const { requestModuleAccess } = await import("@/lib/server/module-access");
    await expect(requestModuleAccess({ id: "u", tenantId: "t" }, "COUNSELING")).rejects.toThrow("MODULE_NOT_FOUND");
  });
});

describe("platform-modules env switch", () => {
  afterEach(() => vi.unstubAllEnvs());
  it("reads MODEL_SCORING_ENABLED (default off)", async () => {
    const { isModelScoringEnabled, platformUnavailableModules } = await import("@/lib/server/platform-modules");
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    expect(isModelScoringEnabled()).toBe(false);
    expect(platformUnavailableModules()).toEqual({ COUNSELING: "NOT_BUILT", QUALITY_MANAGEMENT: "NOT_BUILT", DEVOPS_OPS: "NOT_BUILT", PREDICTIVE_SCORING: "PLATFORM_OFF" });
    vi.stubEnv("MODEL_SCORING_ENABLED", "true");
    expect(isModelScoringEnabled()).toBe(true);
    expect(platformUnavailableModules()).not.toHaveProperty("PREDICTIVE_SCORING");
  });
});
```
  Add to `tests/module-entitlements.test.ts` (inside `describe("Module entitlements")`; add `afterEach` and `vi` to the imports if missing):
```ts
  it("never reports an unbuilt module as enabled, even with an ENABLED row", async () => {
    state.entitlements.push({ tenantId: "tenant-1", moduleKey: "COUNSELING", status: "ENABLED" });
    const { isModuleEnabledForTenant, assertModuleEnabled } = await import("@/lib/server/module-entitlements");
    expect(await isModuleEnabledForTenant("tenant-1", "COUNSELING")).toBe(false);
    await expect(assertModuleEnabled("tenant-1", "COUNSELING", { isPlatformAdmin: true })).rejects.toThrow("MODULE_DISABLED:COUNSELING");
  });

  it("refuses to switch an unbuilt module on, but allows switching it off", async () => {
    state.catalog.push({ key: "COUNSELING", name: "Learning and Counseling Operations", category: "OPERATIONS", isCore: false });
    const { setTenantModuleStatus } = await import("@/lib/server/module-entitlements");
    await expect(setTenantModuleStatus(PLATFORM_ADMIN, "tenant-1", "COUNSELING", "ENABLED")).rejects.toThrow("MODULE_NOT_AVAILABLE");
    await expect(setTenantModuleStatus(PLATFORM_ADMIN, "tenant-1", "COUNSELING", "DISABLED")).resolves.toMatchObject({ status: "DISABLED" });
  });

  it("treats Predictive Scoring as off while MODEL_SCORING_ENABLED is not true", async () => {
    const { isModuleEnabledForTenant } = await import("@/lib/server/module-entitlements");
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    expect(await isModuleEnabledForTenant("tenant-1", "PREDICTIVE_SCORING")).toBe(false);
    vi.stubEnv("MODEL_SCORING_ENABLED", "true");
    expect(await isModuleEnabledForTenant("tenant-1", "PREDICTIVE_SCORING")).toBe(true);
    vi.unstubAllEnvs();
  });
```
- [ ] Step 2: run `npx vitest run tests/module-availability.test.ts tests/module-entitlements.test.ts`. Expected failures: `Cannot find module '@/lib/module-availability'`. After the file exists, the entitlement tests fail: COUNSELING reads `true`, and `setTenantModuleStatus` resolves.
- [ ] Step 3: implementation.
  Create `src/lib/module-availability.ts`:
```ts
// The single list of catalogue modules that must not be offered or switched on (ADM-8, PA-4), and
// of modules that start off. Shared by the server gates and the module screens.
//
//   NOT_BUILT     -- in the catalogue, but no workspace exists behind it. Never enabled.
//   PLATFORM_OFF  -- built, but switched off for every workspace by a platform setting
//                    (Predictive Scoring while MODEL_SCORING_ENABLED is off; owner decision,
//                    phase A: rule scores only until the model fix, audit ML-1..ML-5).
export const NOT_BUILT_MODULE_KEYS = ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"] as const;
// Built, not offered at launch: new workspaces start with these off, and tenant admins only see
// them once their workspace has them.
export const OFF_BY_DEFAULT_MODULE_KEYS = ["VOICE_BOT"] as const;
export const MODEL_SCORING_MODULE_KEY = "PREDICTIVE_SCORING";

export type ModuleAvailability = "AVAILABLE" | "NOT_BUILT" | "PLATFORM_OFF";

const notBuilt = new Set<string>(NOT_BUILT_MODULE_KEYS);
const offByDefault = new Set<string>(OFF_BY_DEFAULT_MODULE_KEYS);

export function moduleAvailability(key: string, options: { modelScoringEnabled: boolean }): ModuleAvailability {
  if (notBuilt.has(key)) return "NOT_BUILT";
  if (key === MODEL_SCORING_MODULE_KEY && !options.modelScoringEnabled) return "PLATFORM_OFF";
  return "AVAILABLE";
}

export function isModuleOnByDefault(key: string) {
  return !notBuilt.has(key) && !offByDefault.has(key);
}

export function isModuleShownToTenant(key: string, status: string, availability: ModuleAvailability) {
  if (availability !== "AVAILABLE") return false;
  if (offByDefault.has(key) && status === "DISABLED") return false;
  return true;
}

export const MODULE_AVAILABILITY_NOTES: Record<Exclude<ModuleAvailability, "AVAILABLE">, string> = {
  NOT_BUILT: "Not built yet. It can't be switched on for any workspace.",
  PLATFORM_OFF: "Switched off for every workspace while model scoring is being improved. Rule-based lead scores keep working.",
};
```
  Create `src/lib/server/platform-modules.ts`:
```ts
import { MODEL_SCORING_MODULE_KEY, NOT_BUILT_MODULE_KEYS, moduleAvailability, type ModuleAvailability } from "@/lib/module-availability";

// Platform switch for model-based scoring (owner decision, phase A): off unless the server sets
// MODEL_SCORING_ENABLED=true. Off stops training, promotion, model scoring and ml-service calls,
// and hides stored predictive scores (they are kept, not deleted).
export function isModelScoringEnabled() {
  return process.env.MODEL_SCORING_ENABLED === "true";
}

export function platformModuleAvailability(key: string): ModuleAvailability {
  return moduleAvailability(key, { modelScoringEnabled: isModelScoringEnabled() });
}

export function platformUnavailableModules(): Record<string, Exclude<ModuleAvailability, "AVAILABLE">> {
  const result: Record<string, Exclude<ModuleAvailability, "AVAILABLE">> = {};
  for (const key of [...NOT_BUILT_MODULE_KEYS, MODEL_SCORING_MODULE_KEY]) {
    const availability = platformModuleAvailability(key);
    if (availability !== "AVAILABLE") result[key] = availability;
  }
  return result;
}
```
  `src/lib/server/module-entitlements.ts` (import `platformModuleAvailability` from `@/lib/server/platform-modules` and `isModuleOnByDefault` is **not** needed here):
  - `getTenantModuleEntitlements`: add `availability: platformModuleAvailability(catalogEntry.key),` to each mapped row.
  - `isModuleEnabledForTenant`: right after `if (!tenantId) return false;` add `if (platformModuleAvailability(moduleKey) !== "AVAILABLE") return false;`.
  - `assertModuleEnabled`: as the first line add `if (platformModuleAvailability(moduleKey) !== "AVAILABLE") throw new Error(\`MODULE_DISABLED:${moduleKey}\`);` (before the platform-admin bypass, so platform admins cannot run model scoring either).
  - `getEffectiveModuleStates`: change the loop body to `states[entry.key] = platformModuleAvailability(entry.key) === "AVAILABLE" && (status === undefined || ENABLED_STATUSES.has(status));` and the `entitled` helper to `(key) => { const status = statusByKey.get(key); return platformModuleAvailability(key) === "AVAILABLE" && (status === undefined || ENABLED_STATUSES.has(status)); }`.
  - `setTenantModuleStatus`: after `if (!catalogEntry) throw new Error("MODULE_NOT_FOUND");` add `if (platformModuleAvailability(moduleKey) === "NOT_BUILT" && ENABLED_STATUSES.has(status)) throw new Error("MODULE_NOT_AVAILABLE");`.
  `src/lib/server/module-access.ts`, `listModulesForTenantAdmin`: import `isModuleShownToTenant` and change `return modules.map(...)` to `return modules.filter((moduleRow: any) => isModuleShownToTenant(moduleRow.key, moduleRow.status, moduleRow.availability)).map(...)`. Update the doc comment: "A tenant admin's view: the modules this workspace can have (not unbuilt or platform-off ones, and off-by-default ones only once enabled)…".
  `src/lib/server/module-health.ts`: delete `const NOT_BUILT = …` (`:50-51`), import `platformModuleAvailability`, and change `:258` to `if (platformModuleAvailability(key) !== "AVAILABLE") return { ...base, moduleKey: key, state: "NOT_AVAILABLE" };`.
  `src/lib/repositories/auth-admin-postgres.ts`: import `platformUnavailableModules`. Replace the `moduleEntitlements` line (`:303`) with
```ts
  // Unbuilt and platform-off modules read as DISABLED everywhere (module-availability.ts).
  const moduleAvailability = platformUnavailableModules();
  const moduleEntitlements = {
    ...Object.fromEntries(moduleEntitlementRows.map((row) => [row.moduleKey, row.status])),
    ...Object.fromEntries(Object.keys(moduleAvailability).map((key) => [key, "DISABLED"])),
  };
```
  and add `moduleAvailability,` to the returned object next to `moduleEntitlements,`.
  `src/components/auth/feature-gate.tsx`, `useModuleEnabled`: before the platform-admin line add
```ts
    // Unbuilt and platform-off modules are off for everyone, platform admins included.
    if ((user as any)?.moduleAvailability?.[moduleKey]) return false;
```
  `src/lib/server/http.ts`, `serverError`: add `if (error instanceof Error && error.message === "MODULE_NOT_AVAILABLE") return NextResponse.json({ message: "This module isn't built yet, so it can't be switched on." }, { status: 400 });`.
  Add `MODEL_SCORING_ENABLED=false` with a one-line comment to `deploy/vps/.env.example` (and `.env.example` if the repo has one): `# Model-based lead scoring (ml-service). Off until the model fix (audit ML-1..ML-5); rule scores are used meanwhile.`
- [ ] Step 4: run `npx vitest run tests/module-availability.test.ts tests/module-entitlements.test.ts tests/module-access.test.ts tests/feature-module-entitlements.test.ts tests/module-gate-audit.test.ts`. Expected: all pass. If an older test asserts that `getTenantModuleEntitlements` rows have an exact shape, add `availability: "AVAILABLE"` to its expectation.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. Real-DB checks (local DB): `npx tsx scripts/module-health-smoke.ts` still reports "placeholder modules show as not built". `npx tsx scripts/module-switches-smoke.ts` passes (VOICE_BOT is still on for a tenant with no rows; A5-9 changes that only through provisioning and the migration).

### Task A5-9: New workspaces start with unbuilt modules and Voice bots off; existing workspaces are corrected  (fixes: PA-4 (module defaults), ADM-8; Voice bots off by default)
**Why:** Provisioning switches on every module the platform admin doesn't untick, including the three unbuilt ones and Voice bots. Voice bots is not offered at launch. Existing workspaces have no entitlement row for these modules, and "no row" means on. So a migration must write explicit rows. Background sweeps such as `voice-bot-calls.ts:87` only respect explicit rows. Workspaces that have already built a voice bot keep Voice bots on.

**Files:**
- Modify `src/lib/tenant-provisioning.ts`: `resolveTenantProvisioning` (`:24-37`), `MODULE_COVERAGE_NOTES` (`:50-56`).
- Modify `src/lib/server/module-access.ts`: `saveModuleBundle` (`:138-161`).
- Modify `src/app/api/platform-admin/modules/route.ts` (one line): add `availability` to each catalogue row.
- Modify `src/app/platform-admin/tenants/create-tenant-dialog.tsx` (`:61-66`, `:186-192`).
- Create `migrations/0161_module_defaults_phase_a.sql`.
- Create `scripts/module-defaults-smoke.ts`.
- Modify `scripts/tenant-provisioning-smoke.ts` (`:15-16`), `scripts/module-switches-smoke.ts` (`:84-92`).
- Modify `tests/tenant-provisioning.test.ts` (add tests).

**Interfaces:**
- `resolveTenantProvisioning(catalog, input)`: a module not chosen in `input.modules` (and not one of the six feature-flag modules) defaults to `isModuleOnByDefault(key)`. Choosing `true` for a NOT_BUILT key throws `Error("MODULE_NOT_AVAILABLE")`, which A5-8 maps to 400.
- `saveModuleBundle` throws `BUNDLE_INVALID: Not built yet: <names>` when a bundle lists an unbuilt module.
- `GET /api/platform-admin/modules` rows: `{ key, name, description, category, isCore, availability }`.

- [ ] Step 1: failing tests. Add to `tests/tenant-provisioning.test.ts`, in the first describe:
```ts
 it('starts unbuilt modules and Voice bots off unless chosen, and refuses switching an unbuilt one on (PA-4)',()=>{
  const full=[...catalog,{key:'COUNSELING',name:'Counseling',category:'OPERATIONS',isCore:false},{key:'VOICE_BOT',name:'Voice bots',category:'AI',isCore:false},{key:'TELEPHONY',name:'Telephony',category:'COMMS',isCore:false}];
  const result=resolveTenantProvisioning(full,input);
  expect(result.modules.find(m=>m.moduleKey==='COUNSELING')?.status).toBe('DISABLED');
  expect(result.modules.find(m=>m.moduleKey==='VOICE_BOT')?.status).toBe('DISABLED');
  expect(result.modules.find(m=>m.moduleKey==='TELEPHONY')?.status).toBe('ENABLED');
  expect(resolveTenantProvisioning(full,{...input,modules:{VOICE_BOT:true}}).modules.find(m=>m.moduleKey==='VOICE_BOT')?.status).toBe('ENABLED');
  expect(()=>resolveTenantProvisioning(full,{...input,modules:{COUNSELING:true}})).toThrow('MODULE_NOT_AVAILABLE');
 });
```
- [ ] Step 2: run `npx vitest run tests/tenant-provisioning.test.ts`. Expected failure: COUNSELING is `ENABLED`.
- [ ] Step 3: implementation.
  `src/lib/tenant-provisioning.ts`: `import { NOT_BUILT_MODULE_KEYS, isModuleOnByDefault } from '@/lib/module-availability';`. In `resolveTenantProvisioning` replace
```ts
  const enabled=input.modules?.[module.key]??(feature?features[feature]:true);
```
  with
```ts
  // Unbuilt modules can't be chosen, and they and Voice bots start off (PA-4; module-availability.ts).
  if(input.modules?.[module.key]===true&&(NOT_BUILT_MODULE_KEYS as readonly string[]).includes(module.key))throw new Error('MODULE_NOT_AVAILABLE');
  const enabled=input.modules?.[module.key]??(feature?features[feature]:isModuleOnByDefault(module.key));
```
  In `MODULE_COVERAGE_NOTES`, delete the three entries `COUNSELING`, `QUALITY_MANAGEMENT`, `DEVOPS_OPS` (the screens now show `MODULE_AVAILABILITY_NOTES.NOT_BUILT`). Add `VOICE_BOT` text after the existing sentence: `' Not offered at launch: new workspaces start with it off.'`
  `src/lib/server/module-access.ts` `saveModuleBundle`: after the `unknown` check add
```ts
  const notBuilt = modules.filter((moduleKey) => (NOT_BUILT_MODULE_KEYS as readonly string[]).includes(moduleKey));
  if (notBuilt.length) throw new Error(`BUNDLE_INVALID: Not built yet: ${notBuilt.map((moduleKey) => catalog.find((entry) => entry.key === moduleKey)?.name ?? moduleKey).join(", ")}`);
```
  `src/app/api/platform-admin/modules/route.ts`: return `(await getModuleCatalog()).map((row: any) => ({ ...row, availability: platformModuleAvailability(row.key) }))` (import from `@/lib/server/platform-modules`).
  `create-tenant-dialog.tsx`:
  - Extend the row type with `availability?: "AVAILABLE" | "NOT_BUILT" | "PLATFORM_OFF"`. Change `:65` to
```ts
            setForm(previous=>({...previous,modules:Object.fromEntries(rows.map(row=>[row.key,row.isCore || (row.availability!=="NOT_BUILT" && (row.key in previous.modules ? previous.modules[row.key] : isModuleOnByDefault(row.key)))]))}));
```
  - The module row (`:189-190`): when `module.availability === "NOT_BUILT"`, render the `Switch` with `disabled` and `checked={false}`, and show `MODULE_AVAILABILITY_NOTES.NOT_BUILT` as the `text-xs text-muted-foreground` line instead of the category. When `"PLATFORM_OFF"`, keep the switch usable and add the `MODULE_AVAILABILITY_NOTES.PLATFORM_OFF` line.
  - The bundle-apply handler (`:79`) must also leave NOT_BUILT modules off: `module.isCore || (module.availability !== "NOT_BUILT" && bundle.modules.includes(module.key))`. Apply the same rule in the matching check (`:75`).
  Create `migrations/0161_module_defaults_phase_a.sql`:
```sql
-- Phase A (product readiness audit ADM-8, PA-4; owner decisions 2026-12): modules that must be
-- off. Same shape as 0126: update an existing row, add one where none exists ("no row" means
-- enabled), and write a TenantModuleAuditLog row for every change. Safe to run twice.
--
-- 1. The three unbuilt catalogue modules (src/lib/module-availability.ts NOT_BUILT_MODULE_KEYS)
--    are DISABLED for every workspace, and any pending requests for them are declined.
with targets as (
  select t.id as "tenantId", m.key as "moduleKey"
  from "Tenant" t
  cross join "PlatformModule" m
  where m.key in ('COUNSELING', 'QUALITY_MANAGEMENT', 'DEVOPS_OPS')
),
changed as (
  update "TenantModuleEntitlement" e
     set status = 'DISABLED', reason = 'Not built yet', "effectiveAt" = now(), "updatedAt" = now(), "trialEndsAt" = null
    from targets
   where e."tenantId" = targets."tenantId" and e."moduleKey" = targets."moduleKey" and e.status <> 'DISABLED'
  returning e."tenantId", e."moduleKey"
),
added as (
  insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason)
  select gen_random_uuid()::text, targets."tenantId", targets."moduleKey", 'DISABLED', 'Not built yet'
    from targets
   where not exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = targets."tenantId" and e."moduleKey" = targets."moduleKey")
  returning "tenantId", "moduleKey"
)
insert into "TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason)
select gen_random_uuid()::text, "tenantId", "moduleKey", 'DISABLED', 'Not built yet'
  from (select "tenantId", "moduleKey" from changed union all select "tenantId", "moduleKey" from added) moved;

update "ModuleAccessRequest"
   set status = 'DECLINED', "resolvedAt" = now(), "resolutionNote" = 'This module isn''t built yet.'
 where status = 'PENDING' and "moduleKey" in ('COUNSELING', 'QUALITY_MANAGEMENT', 'DEVOPS_OPS');

-- 2. Voice bots (migration 0142) is not offered at launch: switch it off for every workspace
--    that has never created a bot. Workspaces with a bot (archived ones count) keep it as it is.
with targets as (
  select t.id as "tenantId"
  from "Tenant" t
  where exists (select 1 from "PlatformModule" m where m.key = 'VOICE_BOT')
    and not exists (select 1 from "VoiceBot" b where b."tenantId" = t.id)
),
changed as (
  update "TenantModuleEntitlement" e
     set status = 'DISABLED', reason = 'Voice bots is off by default; no bot had been built', "effectiveAt" = now(), "updatedAt" = now(), "trialEndsAt" = null
    from targets
   where e."tenantId" = targets."tenantId" and e."moduleKey" = 'VOICE_BOT' and e.status <> 'DISABLED'
  returning e."tenantId"
),
added as (
  insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, reason)
  select gen_random_uuid()::text, targets."tenantId", 'VOICE_BOT', 'DISABLED', 'Voice bots is off by default; no bot had been built'
    from targets
   where not exists (select 1 from "TenantModuleEntitlement" e where e."tenantId" = targets."tenantId" and e."moduleKey" = 'VOICE_BOT')
  returning "tenantId"
)
insert into "TenantModuleAuditLog" (id, "tenantId", "moduleKey", action, reason)
select gen_random_uuid()::text, "tenantId", 'VOICE_BOT', 'DISABLED', 'Voice bots is off by default; no bot had been built'
  from (select "tenantId" from changed union all select "tenantId" from added) moved;
```
  Before relying on it, the executor checks two things. First, that `ModuleAccessRequest.status` accepts `'DECLINED'`: `resolveModuleAccessRequest` already writes it (`module-access.ts:102-117`). Second, that `"resolutionNote"` exists: it is selected in `listModuleAccessRequests`.
  Create `scripts/module-defaults-smoke.ts`:
```ts
/**
 * Local-only real-database check for migration 0161 (phase A module defaults): unbuilt modules
 * off everywhere, Voice bots off where no bot was ever built and untouched where one was, audit
 * rows written, and safe to run twice. Run: npx tsx scripts/module-defaults-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const withoutBot = randomUUID();
  const withBot = randomUUID();
  const ids = [withoutBot, withBot];
  const sql = readFileSync(path.join(process.cwd(), "migrations/0161_module_defaults_phase_a.sql"), "utf8");
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const status = async (tenantId: string, key: string) => (await q(`select status from "TenantModuleEntitlement" where "tenantId" = $1 and "moduleKey" = $2`, [tenantId, key])).rows[0]?.status ?? null;
  try {
    for (const id of ids) await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, $2, now())`, [id, `Module defaults smoke ${id}`]);
    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'COUNSELING', 'ENABLED')`, [randomUUID(), withoutBot]);
    await q(`insert into "VoiceBot" (id, "tenantId", name) values ($1, $2, 'Smoke bot')`, [randomUUID(), withBot]);

    await q(sql);
    for (const key of ["COUNSELING", "QUALITY_MANAGEMENT", "DEVOPS_OPS"]) {
      check((await status(withoutBot, key)) === "DISABLED", `${key} off for workspace without bot`);
      check((await status(withBot, key)) === "DISABLED", `${key} off for workspace with bot`);
    }
    check((await status(withoutBot, "VOICE_BOT")) === "DISABLED", "Voice bots off where no bot was built");
    check((await status(withBot, "VOICE_BOT")) === null, "Voice bots untouched where a bot exists (no row = enabled)");
    const auditCount = async () => Number((await q(`select count(*) from "TenantModuleAuditLog" where "tenantId" = any($1::text[])`, [ids])).rows[0].count);
    const firstRun = await auditCount();
    check(firstRun === 7, `7 audit rows (3 + 3 unbuilt, 1 voice bot), got ${firstRun}`);

    await q(sql); // second run changes nothing
    check((await auditCount()) === firstRun, "second run writes no audit rows");
    console.log(JSON.stringify({ status: "passed", checks }));
  } finally {
    await q(`delete from "TenantModuleAuditLog" where "tenantId" = any($1::text[])`, [ids]).catch(() => undefined);
    await q(`delete from "TenantModuleEntitlement" where "tenantId" = any($1::text[])`, [ids]).catch(() => undefined);
    await q(`delete from "VoiceBot" where "tenantId" = any($1::text[])`, [ids]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1::text[])`, [ids]).catch(() => undefined);
    await pool.end();
  }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
```
  (Run it as the direct/owner connection the other smoke scripts use; `getPool()` picks the URL the same way. If `VoiceBot` needs more NOT NULL columns on the local schema, add them to the insert. Check with `\d "VoiceBot"`; 0142 defines `status`, `config`, `createdAt` and `updatedAt` with defaults.)
  `scripts/tenant-provisioning-smoke.ts`: after the line with `entitlements.length===29`, add
```ts
 for(const key of ['COUNSELING','QUALITY_MANAGEMENT','DEVOPS_OPS','VOICE_BOT'])check(entitlements.find(e=>e.key===key)?.status==='DISABLED'); // PA-4: unbuilt modules and Voice bots start off
 check(entitlements.find(e=>e.key==='TELEPHONY')?.status==='ENABLED');
 await assert.rejects(()=>createTenantWithAdmin({...input,adminEmail:randomUUID()+'@example.invalid',modules:{COUNSELING:true}},actor),/MODULE_NOT_AVAILABLE/);checks++;
```
  The catalogue still has 29 modules. The count check stays.
  `scripts/module-switches-smoke.ts`, step 5 (`:84-92`). The temporary tenant here is inserted directly, has no rows, and so still has Voice bots on. Make the step independent of that default by enabling Voice bots explicitly first, and add an unbuilt-module check:
```ts
    // 5. Telephony off: provider events are refused and nothing is recorded. Voice bots is off by
    // default for real workspaces (migration 0161 / provisioning); switch it on here to test the rule.
    await setTenantModuleStatus(actor, tenant, "VOICE_BOT", "ENABLED", "smoke");
    await rejectsWith(
      setTenantModuleStatus(actor, tenant, "TELEPHONY", "DISABLED"),
      /Voice bots depends on Telephony/,
      "cannot switch Telephony off while Voice bots is on",
    );
    await setTenantModuleStatus(actor, tenant, "VOICE_BOT", "DISABLED", "smoke");
    await setTenantModuleStatus(actor, tenant, "TELEPHONY", "DISABLED", "smoke");
    await rejectsWith(setTenantModuleStatus(actor, tenant, "COUNSELING", "ENABLED"), /MODULE_NOT_AVAILABLE/, "an unbuilt module can't be switched on");
```
  (Keep the two lines that follow, the telephony event refusal and the call-log check, unchanged.)
- [ ] Step 4: run `npx vitest run tests/tenant-provisioning.test.ts`. Expected: pass. Apply the migration locally: `npm run db:migrate:local`. Then:
  - `npx tsx scripts/module-defaults-smoke.ts` → `{"status":"passed","checks":10}`
  - `npx tsx scripts/tenant-provisioning-smoke.ts` → passed
  - `npx tsx scripts/module-switches-smoke.ts` → passed
  - `npx tsx scripts/module-health-smoke.ts` → passed
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .`, `npm run lint:crm` and `npm run test`. Run `npm run db:check-migrations`, which lists 0161 as applied. Manual check as platform admin:
  - Tenants › New tenant: Counseling, Quality Management and DevOps & Ops show "Not built yet" with a disabled switch. Voice bots starts off and can be switched on. The "N of 29 modules enabled" count drops by 4.
  - An existing tenant without bots shows Voice bots "DISABLED", and its module audit tab shows the migration reason.
  - Module bundles: saving a bundle that ticks DevOps & Ops shows "Not built yet: DevOps & Ops".

### Task A5-10: Module screens: platform admin sees "Not built yet" and can't enable it; tenants see only modules they can have  (fixes: ADM-8 (screens and wording))
**Why:** After A5-8/A5-9 the server refuses these changes, but the platform-admin tenant page still offers "Enabled"/"Trial" for unbuilt modules. The tenant Modules page still talks about a "platform administrator", which means nothing to a customer.

**Files:**
- Modify `src/app/platform-admin/tenants/[id]/page.tsx`: `ModuleEntitlement` type (`:36-48`), module rows (`:670-701`).
- Modify `src/app/dashboard/settings/workspace/modules/page.tsx` (`:72`, `:101`, `:155`): wording only.
- Modify `src/components/admin/module-health.tsx` (`:22`): the `NOT_AVAILABLE` label.

**Interfaces:**
- Consumes: `availability` on rows from `GET /api/platform-admin/tenants/[id]/modules` (A5-8, `getTenantModuleEntitlements`), and `MODULE_AVAILABILITY_NOTES` from `src/lib/module-availability.ts`.
- No new server interface. This is UI only, so there is no unit test; the server rule it mirrors is tested in A5-8.

- [ ] Step 1: no new automated test. The server behaviour is covered by `tests/module-entitlements.test.ts` ("refuses to switch an unbuilt module on") from A5-8. Write the manual checklist in Step 5 before changing anything, and run it once against the current UI to confirm it fails: the unbuilt rows offer "Enabled".
- [ ] Step 2: run `npx vitest run tests/module-entitlements.test.ts`. Expected: pass (A5-8 is done). This confirms the server already refuses what the UI will now hide.
- [ ] Step 3: implementation.
  `src/app/platform-admin/tenants/[id]/page.tsx`:
  - add `availability?: "AVAILABLE" | "NOT_BUILT" | "PLATFORM_OFF";` to `ModuleEntitlement`, and import `MODULE_AVAILABILITY_NOTES` from `@/lib/module-availability`.
  - in the row, after the Core badge, add:
```tsx
{module.availability === "NOT_BUILT" && <Badge variant="outline" className="rounded-md text-xs">Not built yet</Badge>}
{module.availability === "PLATFORM_OFF" && <Badge variant="outline" className="rounded-md text-xs">Off platform-wide</Badge>}
```
  - after the `MODULE_COVERAGE_NOTES` line, add `{module.availability && module.availability !== "AVAILABLE" && <p className="mt-2 text-xs text-muted-foreground">{MODULE_AVAILABILITY_NOTES[module.availability]}</p>}`.
  - the status `<Select>`: `disabled={module.isCore || savingModule === module.key}` stays. Inside `SelectContent`, render the "Enabled" and "Trial" items only when `module.availability !== "NOT_BUILT"`. An unbuilt module can then only be Disabled or Suspended, matching the server.
  `src/app/dashboard/settings/workspace/modules/page.tsx`:
  - `PageHeader` description → `"What your workspace includes. Ask for another module here; your CRM provider adds it to your plan."`
  - success toast (`:72`) → `` `Request for ${requesting.name} sent` ``
  - dialog text (`:155`) → `"Your CRM provider gets your request and replies by notification."`
  (These keep the vendor name out of the UI for the phase-C white-label.)
  `src/components/admin/module-health.tsx:22`: `NOT_AVAILABLE: "Not available"`. The state now covers both unbuilt modules and the platform-off Predictive Scoring. The platform-admin row shows the precise reason from `MODULE_AVAILABILITY_NOTES`. Update `scripts/ui-module-health-smoke.cjs` if it asserts the text "Not built yet": `/usr/bin/grep -n "Not built" scripts/*.cjs`.
- [ ] Step 4: run `npx vitest run tests/module-entitlements.test.ts tests/module-availability.test.ts`. Expected: pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. Manual checklist (desktop and 375 px wide, per 27_UI_DESIGN_STANDARD.md):
  1. Platform admin › Tenants › (any) › Modules: Counseling, Quality Management and DevOps & Ops show the "Not built yet" badge and note, and the status menu offers only Suspended/Disabled. Predictive Scoring shows "Off platform-wide" and its note.
  2. Choosing Disabled for an unbuilt module works. Calling `PATCH …/modules/COUNSELING {"status":"ENABLED"}` from the console returns 400 "This module isn't built yet…".
  3. Tenant admin › Settings › Modules: those three are absent, Predictive Scoring is absent while the switch is off, and Voice bots is absent unless the workspace has it on. No "platform administrator" wording remains.
  4. A workspace with Voice bots enabled (it has a bot) still sees Voice bots as Enabled.

### Task A5-11: Platform switch that turns model scoring off (server side)  (fixes: owner decision "ML scores off in phase A"; ML-1…ML-5 exposure, ML-4 silent fallbacks, ML-6 load)
**Why:** The owner decided that model scores are not shown in phase A. Today, training, promotion and scoring run whenever a workspace has Predictive Scoring. The model's probability is even written into `Lead.score`. Stored band/probability/"confidence"/"duplicate risk"/"suggested close date" values reach lists, record pages, filters, exports, reports, the AI assistant and next-best-action. One platform switch, `MODEL_SCORING_ENABLED` (default off, A5-8), must stop all of it and hide stored scores **without deleting them**. Turning the switch on later brings everything back as it was.

**Files:**
- Modify `src/lib/server/ml-service-client.ts` (`mlServiceConfig`, `:43-47`).
- Modify `src/lib/server/self-learning-scoring.ts` (`processDueScheduledScoringRetraining`, `:1397`).
- Modify `scripts/worker.ts` (`scoring.recomputeSelfLearning` branch, `:239-257`).
- Modify `src/lib/repositories/leads-postgres.ts` (`RECORD_SCORE_SUBQUERY` `:60`, `getPredictiveScoreMap` `:135-152`).
- Modify `src/lib/repositories/opportunities-postgres.ts` (the `RECORD_SCORE_SUBQUERY` constant near `:57`, `getPredictiveScoreMap` `:122-139`).
- Modify `src/lib/query-filters.ts` (`FilterColumnEntry.subquery` `:306-310`, `buildGroupedFilterClause` `:351-364`).
- Modify `src/lib/server/exports.ts` (LEADS `:388-408`, OPPORTUNITIES `:444-462`).
- Modify `src/lib/server/reporting-query.ts` (`:657`).
- Modify `src/lib/server/connector-health.ts` (`checkMlService`, `:99-101`).
- Create `tests/model-scoring-switch.test.ts`.
- Existing tests that exercise model behaviour get `vi.stubEnv("MODEL_SCORING_ENABLED", "true")` (Step 4).

**Interfaces:**
- Consumes: `isModelScoringEnabled()` from `src/lib/server/platform-modules.ts` (A5-8). Because PREDICTIVE_SCORING is PLATFORM_OFF, every existing `assertModuleEnabled`/`assertTenantModule(…, "PREDICTIVE_SCORING")` in `self-learning-scoring.ts` already throws `MODULE_DISABLED:PREDICTIVE_SCORING`, for platform admins too. That covers settings, scores, history, features, models, promote (also from the approval inbox), overrides and recompute. Their routes already answer 403 "Predictive Scoring module is disabled…".
- Produces: `FilterColumnEntry.subquery.enabled?: () => boolean`. When it returns false, the condition compiles to `false` (it matches nothing).
- Behaviour when off:

| Surface | Off behaviour |
|---|---|
| Scheduled retraining job | returns `{ processed: 0, results: [], skipped: "MODEL_SCORING_OFF" }`; no DB reads, no locks |
| Queued `scoring.recomputeSelfLearning` jobs | finish as `{ skipped: "MODEL_SCORING_OFF" }`, no notification |
| ml-service `/train`, `/score`, `/nba-score-batch` | never called (client returns null; NBA keeps its deterministic score) |
| `lead.predictiveScore`, `opportunity.predictiveScore` | `null` (the RecordScore table is not read) |
| list/view/audience filters on `predictive*` fields | match nothing |
| lead/opportunity exports | no predictive columns; predictive filter conditions match nothing |
| custom reports using the `recordScore` object | score columns empty |
| connector health "ML Service" | `not_configured`, "Model scoring is switched off (MODEL_SCORING_ENABLED)" |

- [ ] Step 1: failing test. Create `tests/model-scoring-switch.test.ts`:
```ts
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(async () => [] as any[]), queryOne: vi.fn(async () => null), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ ...db, queryAsSystem: db.query, queryOneAsSystem: db.queryOne, executeAsSystem: db.execute }));

import { buildGroupedFilterClause, type FilterColumnEntry } from "@/lib/query-filters";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("ml-service client follows the model-scoring switch", () => {
  beforeEach(() => vi.stubEnv("ML_SERVICE_URL", "http://ml-service:8000"));

  it("calls nothing while model scoring is off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const { trainViaMlService, scoreNbaCandidatesBatchViaMlService } = await import("@/lib/server/ml-service-client");
    expect(await trainViaMlService({ tenantId: "t", targetModule: "LEAD", lookbackDays: 30, minimumHistoricalRecords: 20 })).toBeNull();
    expect(await scoreNbaCandidatesBatchViaMlService({ tenantId: "t", candidates: [{ key: "r", actionType: "CALL", features: {} }] })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("calls ml-service when model scoring is on", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "true");
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ trained: false }), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { trainViaMlService } = await import("@/lib/server/ml-service-client");
    await trainViaMlService({ tenantId: "t", targetModule: "LEAD", lookbackDays: 30, minimumHistoricalRecords: 20 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("scheduled retraining", () => {
  it("does nothing while model scoring is off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    db.query.mockClear();
    const { processDueScheduledScoringRetraining } = await import("@/lib/server/self-learning-scoring");
    expect(await processDueScheduledScoringRetraining(10)).toEqual({ processed: 0, results: [], skipped: "MODEL_SCORING_OFF" });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("stored predictive scores are hidden, not deleted", () => {
  it("does not read RecordScore for a lead while model scoring is off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    db.query.mockClear();
    db.queryOne.mockResolvedValueOnce({ id: "lead-1", tenantId: "tenant-1", name: "A", status: "NEW", ownerId: null });
    const { getLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    const lead: any = await getLeadForTenant({ id: "u", tenantId: "tenant-1" }, "lead-1");
    expect(lead.predictiveScore).toBeNull();
    expect(db.query.mock.calls.some((call) => String(call[0]).includes('from "RecordScore"'))).toBe(false);
  });

  it("makes a predictive filter match nothing while off, and work while on", () => {
    let on = false;
    const columns = new Map<string, FilterColumnEntry>([
      ["predictiveScoreBand", { column: "scoreBand", kind: "select", subquery: { table: '"RecordScore"', matchColumn: '"recordId"', recordType: "LEAD", enabled: () => on } }],
      ["source", { column: "source", kind: "text" }],
    ]);
    const groups = [{ logic: "OR", conditions: [{ field: "predictiveScoreBand", operator: "equals", value: "HOT" }, { field: "source", operator: "equals", value: "web" }] }];
    const offClauses: string[] = [];
    buildGroupedFilterClause(offClauses, [], groups as any, columns, undefined, "tenant-1");
    expect(offClauses[0]).toMatch(/^\(false OR /);
    on = true;
    const onClauses: string[] = [];
    buildGroupedFilterClause(onClauses, [], groups as any, columns, undefined, "tenant-1");
    expect(onClauses[0]).toContain('id in (select "recordId" from "RecordScore"');
  });
});
```
  (If `getLeadForTenant` makes extra `queryOne` calls in this harness, such as owner names or custom fields, mock `@/lib/repositories/custom-field-values-postgres` the way `tests/leads-postgres.test.ts:24-29` does, and keep the assertion on `db.query` calls.)
- [ ] Step 2: run `npx vitest run tests/model-scoring-switch.test.ts`. Expected failures: fetch is called while off; retraining returns `{ processed: 0, results: [] }` without `skipped`, after querying; a `RecordScore` query is made; the off filter contains `id in (select …)`.
- [ ] Step 3: implementation.
  1. `src/lib/server/ml-service-client.ts`: `import { isModelScoringEnabled } from "@/lib/server/platform-modules";` and in `mlServiceConfig()` add as the first line: `if (!isModelScoringEnabled()) return null; // phase A: model scoring is off platform-wide`. Update the file's top comment to mention the switch.
  2. `src/lib/server/self-learning-scoring.ts`: import `isModelScoringEnabled`. As the first line of `processDueScheduledScoringRetraining`: `if (!isModelScoringEnabled()) return { processed: 0, results: [] as Array<Record<string, unknown>>, skipped: "MODEL_SCORING_OFF" as const };`. Also, at the top of `recomputeSelfLearningScoresForTenant` (before `assertModuleEnabled`), add `if (!isModelScoringEnabled()) throw new Error("MODULE_DISABLED:PREDICTIVE_SCORING");`. This is the same error the module gate gives; it is explicit so the guarantee holds even if the module gate changes.
  3. `scripts/worker.ts`, in the `scoring.recomputeSelfLearning` branch, before calling `recomputeSelfLearningScoresForTenant`: `if (!isModelScoringEnabled()) return { skipped: "MODEL_SCORING_OFF" };` (import from `@/lib/server/platform-modules`).
  4. `src/lib/query-filters.ts`: add `enabled?: () => boolean; // false: the condition matches nothing (e.g. model scores switched off)` to the `subquery` type. In `buildGroupedFilterClause`, at the top of `if (entry.subquery) {`, add:
```ts
        if (entry.subquery.enabled && !entry.subquery.enabled()) {
          groupClauses.push("false");
          continue;
        }
```
  5. `leads-postgres.ts` and `opportunities-postgres.ts`: import `isModelScoringEnabled`. Change each `RECORD_SCORE_SUBQUERY` to `{ table: '"RecordScore"', matchColumn: '"recordId"', recordType: "LEAD" /* or "OPPORTUNITY" */, enabled: isModelScoringEnabled }`. In both `getPredictiveScoreMap` functions, change the first line to `if (!recordIds.length || !isModelScoringEnabled()) return new Map<string, any>();` with the comment `// Phase A: stored model scores are kept but not shown while model scoring is off.`
  6. `src/lib/server/exports.ts`: import `isModelScoringEnabled`. In the LEADS and OPPORTUNITIES branches, define `const modelScores = isModelScoringEnabled();` and:
     - in the `applyMappedConditions` maps, wrap each `rs.…` expression as `modelScores ? \`rs."scoreBand"\` : "null"` (a `null` column makes the condition unknown, so the row is excluded, the same as the list);
     - build the predictive part of the SELECT only when `modelScores`. LEADS: move the eight `rs.… as "…"` items into `const leadScoreColumns = modelScores ? \`rs."scoreBand" as "Predictive Score Band", …, rs."nextBestAction" as "Recommended Next Action",\` : "";` and interpolate it after `l.score as "Score",`. Also rename that header to `"Score (rules)"` and change `LEAD_EXPORT_FIELD_ALIASES` from `Score: "score"` to `"Score (rules)": "score"`. OPPORTUNITIES: the same with its seven `rs.` items, including `"Suggested Close Date"`.
  7. `src/lib/server/reporting-query.ts:657`: `const needRecordScores = neededObjects.has("recordScore") && isModelScoringEnabled();`.
  8. `src/lib/server/connector-health.ts`, `checkMlService`: first line `if (!isModelScoringEnabled()) return { key: "ml_service", label: "ML Service", status: "not_configured", detail: "Model scoring is switched off (MODEL_SCORING_ENABLED)" };`.
  9. Ops (no code): with the switch off, the `ml-service` container in `deploy/vps/docker-compose.yml` receives no traffic. It can stay running or be stopped; nothing depends on it. Put that in the deploy notes.
- [ ] Step 4: run `npx vitest run tests/model-scoring-switch.test.ts`. Expected: pass. Then `npm run test`. Some existing files test model behaviour and now see the switch off by default: `tests/self-learning-scoring.test.ts`, `tests/predictive-scoring-postgres.test.ts`, `tests/next-best-action.test.ts`, `tests/approval-inbox.test.ts`, `tests/connector-health.test.ts`, `tests/ai-assistant.test.ts`, `tests/call-scripts.test.ts`, `tests/inbuilt-reports-postgres.test.ts`, `tests/reports-dashboards-postgres.test.ts`, `tests/leads-postgres.test.ts`, `tests/opportunities-postgres.test.ts`, `tests/dedupe.test.ts`, `tests/record-scope.test.ts`. For each **failing** one whose assertions are about model output (scores, RecordScore rows, ml-service calls), add at the top of the file `beforeAll(() => { vi.stubEnv("MODEL_SCORING_ENABLED", "true"); }); afterAll(() => { vi.unstubAllEnvs(); });` (import `beforeAll`/`afterAll`). Do **not** change assertions. If a failure is about anything else, stop and investigate. Expected: full suite green.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. Real-DB smoke (local) with the switch off: start the worker (`npm run worker`) for one minute. The log shows `scoring.processScheduledRetraining` returning `skipped: MODEL_SCORING_OFF`, and no request reaches ml-service (`docker compose logs ml-service` is quiet). `select count(*) from "RecordScore"` is unchanged before and after a day of use, so stored scores are kept. With `MODEL_SCORING_ENABLED=true` and a restart, the lead record page shows the stored predictive panel again.

### Task A5-12: Keep rule-based scores current, and replace model-written scores  (fixes: owner decision "rule-based scores only"; prerequisite for A5-13's Score column)
**Why:** With model scoring off, the only score reps see is `Lead.score` from the workspace's scoring rules. Today that number is wrong in three ways:
1. New leads are inserted with `score = 0`.
2. Edits never rescore.
3. In workspaces where self-learning ran, `Lead.score` holds the **model's** probability (`self-learning-scoring.ts:1691-1697`, `:1758-1763`).

Rule scores must be computed on create and on update, and recomputed once for every workspace when this ships. The rule recompute also stops bumping `updatedAt`. A score is derived data, not an edit. Bumping it would make lists sorted by "Updated" jump after an admin clicks "Recompute All" (owner decision 25 removed the stale-save check, so open edit forms are not affected either way).

**Files:**
- Create `src/lib/server/lead-rule-score.ts`.
- Modify `src/lib/server/admin-modules.ts`: delete `evaluateRuleAgainstLead` (`:106-127`) and use the new module in `recomputeLeadScoresForTenant` (`:589-631`).
- Modify `src/lib/repositories/leads-postgres.ts`: `createLeadForTenant` insert (`:527-545`), and `updateLeadForTenant` as rewritten in A5-3.
- Create `scripts/recompute-rule-scores.ts` (one-time, run on deploy).
- Create `tests/lead-rule-score.test.ts`. Modify `tests/leads-postgres.test.ts` (one test).

**Interfaces (produced, `src/lib/server/lead-rule-score.ts`):**
```ts
export type LeadScoringRuleRow = { fieldKey: string; operator: string; value: unknown; scoreChange: number | string | null; order?: number };
export function evaluateRuleAgainstLead(rule: LeadScoringRuleRow, lead: Record<string, unknown>): boolean;   // moved unchanged from admin-modules.ts
export function ruleScoreForLead(rules: LeadScoringRuleRow[], lead: Record<string, unknown>): number;     // sum of matching rules, clamped 0..100
export async function loadActiveLeadScoringRules(tenantId: string | null | undefined, client?: Queryable): Promise<LeadScoringRuleRow[]>;
```

- [ ] Step 1: failing tests. Create `tests/lead-rule-score.test.ts`:
```ts
import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(async () => [] as any[]) }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: vi.fn(), execute: vi.fn() }));

import { evaluateRuleAgainstLead, loadActiveLeadScoringRules, ruleScoreForLead } from "@/lib/server/lead-rule-score";

const rules = [
  { fieldKey: "source", operator: "EQUALS", value: "web", scoreChange: 30 },
  { fieldKey: "email", operator: "IS_SET", value: null, scoreChange: 20 },
  { fieldKey: "company", operator: "CONTAINS", value: "univ", scoreChange: 70 },
  { fieldKey: "status", operator: "EQUALS", value: "LOST", scoreChange: -50 },
];

describe("rule-based lead score", () => {
  it("adds the matching rules", () => {
    expect(ruleScoreForLead(rules, { source: "web", email: "a@x.com" })).toBe(50);
  });
  it("clamps to 0..100", () => {
    expect(ruleScoreForLead(rules, { source: "web", email: "a@x.com", company: "State University" })).toBe(100);
    expect(ruleScoreForLead(rules, { status: "LOST" })).toBe(0);
  });
  it("keeps the existing operators", () => {
    expect(evaluateRuleAgainstLead({ fieldKey: "phone", operator: "IS_NOT_SET", value: null, scoreChange: 1 }, { phone: "" })).toBe(true);
    expect(evaluateRuleAgainstLead({ fieldKey: "score", operator: "GT", value: "10", scoreChange: 1 }, { score: 11 })).toBe(true);
    expect(evaluateRuleAgainstLead({ fieldKey: "source", operator: "UNKNOWN", value: "x", scoreChange: 1 }, { source: "x" })).toBe(false);
  });
  it("loads only active, non-archived rules for the tenant", async () => {
    await loadActiveLeadScoringRules("tenant-1");
    const [sql, params] = db.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('"isActive" = true');
    expect(sql).toContain('"deletedAt" is null');
    expect(params).toEqual(["tenant-1"]);
  });
});
```
  Add to the BE-17 describe in `tests/leads-postgres.test.ts` (from A5-3):
```ts
  it("rescores the lead by the workspace's rules in the same update", async () => {
    queryMock.mockImplementation(async (sql: string) => String(sql).includes('from "LeadScoringRule"')
      ? [{ fieldKey: "source", operator: "EQUALS", value: "web", scoreChange: 30 }]
      : []);
    const { updateLeadForTenant } = await import("@/lib/repositories/leads-postgres");
    await updateLeadForTenant({ id: "user-1", tenantId: "tenant-1" }, "lead-1", { source: "web" });
    const updateCall = queryOneMock.mock.calls.find((call) => String(call[0]).startsWith('update "Lead"'))!;
    expect(String(updateCall[0])).toMatch(/score = \$\d+/);
    expect(updateCall[1]).toContain(30);
  });
```
- [ ] Step 2: run `npx vitest run tests/lead-rule-score.test.ts tests/leads-postgres.test.ts`. Expected failures: `Cannot find module '@/lib/server/lead-rule-score'`, and the update SQL has no `score =`.
- [ ] Step 3: implementation.
  Create `src/lib/server/lead-rule-score.ts`:
```ts
import { query, type Queryable } from "@/lib/db/query";

// Rule-based lead score (Settings › Automation › Lead scoring › Rules): the sum of the active
// rules a lead matches, 0..100. Phase A shows only this score (model scoring is off, A5-11), so
// it is kept current on create and update, not only by "Recompute All".
export type LeadScoringRuleRow = { fieldKey: string; operator: string; value: unknown; scoreChange: number | string | null; order?: number };

export function evaluateRuleAgainstLead(rule: LeadScoringRuleRow, lead: Record<string, unknown>) {
  const fieldValue = lead[rule.fieldKey];
  const compareValue = rule.value;
  switch (rule.operator) {
    case "EQUALS":
      return String(fieldValue ?? "") === String(compareValue ?? "");
    case "NOT_EQUALS":
      return String(fieldValue ?? "") !== String(compareValue ?? "");
    case "CONTAINS":
      return String(fieldValue ?? "").toLowerCase().includes(String(compareValue ?? "").toLowerCase());
    case "GT":
      return Number(fieldValue ?? 0) > Number(compareValue ?? 0);
    case "LT":
      return Number(fieldValue ?? 0) < Number(compareValue ?? 0);
    case "IS_SET":
      return fieldValue !== null && fieldValue !== undefined && String(fieldValue) !== "";
    case "IS_NOT_SET":
      return fieldValue === null || fieldValue === undefined || String(fieldValue) === "";
    default:
      return false;
  }
}

export function ruleScoreForLead(rules: LeadScoringRuleRow[], lead: Record<string, unknown>) {
  let score = 0;
  for (const rule of rules) if (evaluateRuleAgainstLead(rule, lead)) score += Number(rule.scoreChange ?? 0);
  return Math.max(0, Math.min(100, score));
}

export async function loadActiveLeadScoringRules(tenantId: string | null | undefined, client?: Queryable) {
  if (!tenantId) return [];
  return query<LeadScoringRuleRow>(
    `select "fieldKey", operator, value, "scoreChange", "order" from "LeadScoringRule"
      where "tenantId" = $1 and "isActive" = true and "deletedAt" is null order by "order" asc`,
    [tenantId],
    client,
  );
}
```
  (`query(text, values, client?)` takes the transaction client as its third argument, `src/lib/db/query.ts:94-97`.)
  `src/lib/server/admin-modules.ts`: delete `evaluateRuleAgainstLead`, `import { ruleScoreForLead } from "@/lib/server/lead-rule-score";`. In `recomputeLeadScoresForTenant`, replace the inner score loop with `const nextScore = ruleScoreForLead(activeRules, lead);` and change the batch update to stop touching `updatedAt`:
```ts
      await executeAsSystem(
        `update "Lead" l set score = v.score
         from unnest($1::text[], $2::int[]) as v(id, score)
         where l."tenantId" = $3 and l.id = v.id`,
        [ids, scores, tenantId],
      );
```
  (and drop the now-unused `now`). Add the comment: `// A score is derived, not an edit: updatedAt is left alone so "Updated" sorting isn't disturbed.`
  `src/lib/repositories/leads-postgres.ts` (import `loadActiveLeadScoringRules, ruleScoreForLead`):
  - `createLeadForTenant`, inside `write(client)` before the insert: `const score = ruleScoreForLead(await loadActiveLeadScoringRules(user.tenantId, client), { name: payload.name, email: payload.email, phone: payload.phone, company: payload.company, source: payload.source, status });`. In the insert SQL replace the literal `0` (score) with `$13`, and append `score` as the 13th value.
  - `updateLeadForTenant` (A5-3 version), inside the transaction right after the `if (!locked) return null;` line (A5-3 has no stale check since owner decision 25):
```ts
    // Rule score from the values the row will have after this save (A5-12).
    const nextValues: Record<string, unknown> = { ...locked };
    for (const [column, value] of patch) nextValues[column.replace(/"/g, "")] = value;
    const ruleScore = ruleScoreForLead(await loadActiveLeadScoringRules(user.tenantId, client), nextValues);
    if (Number(locked.score) !== ruleScore) patch.push(["score", ruleScore]);
```
  `patch` is a `const` array declared before the transaction; `push` is fine. Because `patch` is built before the transaction, this push must stay inside the callback before `sets` is built.
  Create `scripts/recompute-rule-scores.ts`, run once after deploy. It replaces any model-written `Lead.score` with the rule score:
```ts
/**
 * One-time (phase A, A5-12): recompute every workspace's lead scores from its scoring rules, so
 * no lead keeps a score written by the model (self-learning used to overwrite Lead.score).
 * Safe to re-run. Run: npx tsx scripts/recompute-rule-scores.ts
 */
import { getPool } from "../src/lib/db/pool";
import { recomputeLeadScoresForTenant } from "../src/lib/server/admin-modules";

async function main() {
  const pool = getPool();
  const tenants = (await pool.query(`select id from "Tenant" order by id`)).rows as Array<{ id: string }>;
  let leads = 0;
  let changed = 0;
  for (const tenant of tenants) {
    const result = await recomputeLeadScoresForTenant({ id: "system", tenantId: tenant.id } as any);
    leads += result.count;
    changed += result.changed;
  }
  console.log(JSON.stringify({ status: "done", tenants: tenants.length, leads, changed }));
  await pool.end();
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
```
  (`recomputeLeadScoresForTenant` is what the worker job already calls with `{ id, tenantId }`, `scripts/worker.ts:226-233`. Its rule read uses `query`. If that needs a tenant context outside the worker, use the same call the worker makes; check by running it locally first.)
- [ ] Step 4: run `npx vitest run tests/lead-rule-score.test.ts tests/leads-postgres.test.ts tests/leads-crud.test.ts`. Expected: pass. Then, against the local DB: `npx tsx scripts/recompute-rule-scores.ts` prints `{"status":"done",…}`. `select count(*) from "Lead" where score > 100 or score < 0` returns 0.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .`, `npm run lint:crm` and `npm run test`. Manual check: add a rule "Source equals web → +30". Create a lead with source web; the list shows 30 straight away. Change its source to "referral"; it shows 0. Click "Recompute All"; the lead's "Updated" time does not change. **Deploy note:** run `scripts/recompute-rule-scores.ts` once on production after this release (add it to the release checklist).

### Task A5-13: What reps and admins see with model scoring off: rule score, no fake predictions, no settings that do nothing  (fixes: owner decision; ML-5 (UI); ML-8)
**Why:** After A5-11 the predictive data is `null`, but the screens still have a "Scoring" tab and a Score column that now shows "—" everywhere. They still offer "Score band / Score confidence / Likelihood" filters that match nothing. The admin page still offers a whole "Predictive" section. ML-8: "Objective", "Fallback Mode" and "Promotion Approval (Auto-promote if better)" are saved but never read by any scoring code; `lowConfidenceFallbackRules` has no UI. Reps need one honest number, the rule score, labelled as such.

**What reps will see (plain words, for release notes):**
- **Leads list:** the Score column shows the lead's **rule score** (0–100). It is worked out from the scoring rules your admin set up, such as "came from the website: +30". Hovering says "Rule score from your workspace's scoring rules". There is no coloured band dot, no "% likely to convert" and no "confidence". Sorting by Score sorts by this number.
- **Lead page:** "Key facts › Score" shows the same rule score. There is no "Scoring" tab.
- **Opportunities:** no Score column and no "Scoring" tab (there are no rule scores for opportunities).
- **Filters:** "Score band", "Score confidence", "Likelihood to convert/win" and "Stall risk" are gone from the filter pickers. Filter on "Score" (the rule score) instead. Saved views that still contain one of the old conditions show no records until that condition is removed (see Risks).
- **Admins:** Settings › Automation › Lead scoring shows only the Rules, with the note "Model-based scoring is switched off while we improve it. Scores come from your rules below." The page is now available even when the Predictive Scoring module is off, because rules don't depend on it.

**Files:**
- Create `src/lib/display/score.ts`.
- Modify `src/app/dashboard/leads/columns.tsx` (`:58-79` `ScoreCell`).
- Modify `src/app/dashboard/leads/[id]/page.tsx` (`:57` `TABS`, `:229-230`, `:284`, `:308`, `:384`).
- Modify `src/app/dashboard/opportunities/[id]/page.tsx` (`:56` `TABS`, `:261`, `:306`, `:358`).
- Modify `src/app/dashboard/opportunities/page.tsx` (`:312-330` Score column, `:345-347` filter fields).
- Modify `src/app/dashboard/leads/page.tsx` (`:343` labels, `:394-397` filter fields).
- Modify `src/app/dashboard/settings/automation/lead-scoring/page.tsx` (`:179-184` state, `:302-307` loading, `:430-470` header and tabs, `:515-596` remove ML-8 controls).
- Modify `src/lib/settings-pages.ts` (`:68`).
- Create `tests/score-display.test.ts`.

**Interfaces (produced, `src/lib/display/score.ts`, pure, no React):**
```ts
export type LeadScoreDisplay = { kind: "PREDICTIVE" | "RULE" | "NONE"; value: number | null; label: string };
export function leadScoreDisplay(lead: { score?: number | null; predictiveScore?: { conversionProbability?: number | null } | null }): LeadScoreDisplay;
export function isModelScoreField(key: string): boolean;               // "predictive…" and "predictiveScore.…" keys
export function withoutModelScoreFields<T extends { key: string }>(fields: T[], modelScoringOn: boolean): T[];
```
- Consumes: `useModuleEnabled("PREDICTIVE_SCORING")`. After A5-8 it returns false for everyone, platform admins included, while the switch is off.

- [ ] Step 1: failing test. Create `tests/score-display.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { isModelScoreField, leadScoreDisplay, withoutModelScoreFields } from "@/lib/display/score";

describe("score display (phase A: rule scores only)", () => {
  it("shows the rule score when there is no model score", () => {
    expect(leadScoreDisplay({ score: 30, predictiveScore: null })).toEqual({ kind: "RULE", value: 30, label: "Rule score from your workspace's scoring rules" });
    expect(leadScoreDisplay({ score: 0 })).toMatchObject({ kind: "RULE", value: 0 });
  });
  it("shows the model score only when one is present (model scoring on)", () => {
    expect(leadScoreDisplay({ score: 30, predictiveScore: { conversionProbability: 72.4 } })).toMatchObject({ kind: "PREDICTIVE", value: 72 });
  });
  it("shows nothing without any score", () => {
    expect(leadScoreDisplay({ score: null })).toEqual({ kind: "NONE", value: null, label: "Not scored" });
  });
  it("recognises and removes model-score fields while model scoring is off", () => {
    expect(isModelScoreField("predictiveScoreBand")).toBe(true);
    expect(isModelScoreField("predictiveScore.duplicateRisk")).toBe(true);
    expect(isModelScoreField("score")).toBe(false);
    const fields = [{ key: "score" }, { key: "predictiveScoreBand" }, { key: "predictiveScore.confidence" }];
    expect(withoutModelScoreFields(fields, false).map((field) => field.key)).toEqual(["score"]);
    expect(withoutModelScoreFields(fields, true)).toHaveLength(3);
  });
});
```
- [ ] Step 2: run `npx vitest run tests/score-display.test.ts`. Expected failure: `Cannot find module '@/lib/display/score'`.
- [ ] Step 3: implementation.
  Create `src/lib/display/score.ts`:
```ts
// Phase A (owner decision): model scores are switched off platform-wide (MODEL_SCORING_ENABLED),
// so the score people see is the rule score (Lead.score, from Settings › Lead scoring › Rules).
// When model scoring is on and a record has a model score, that is shown instead.
export type LeadScoreDisplay = { kind: "PREDICTIVE" | "RULE" | "NONE"; value: number | null; label: string };

export function leadScoreDisplay(lead: { score?: number | null; predictiveScore?: { conversionProbability?: number | null } | null }): LeadScoreDisplay {
  const model = lead.predictiveScore?.conversionProbability;
  if (typeof model === "number") return { kind: "PREDICTIVE", value: Math.round(model), label: "Model score" };
  if (typeof lead.score === "number") return { kind: "RULE", value: Math.round(lead.score), label: "Rule score from your workspace's scoring rules" };
  return { kind: "NONE", value: null, label: "Not scored" };
}

export function isModelScoreField(key: string) {
  return key.startsWith("predictive");
}

export function withoutModelScoreFields<T extends { key: string }>(fields: T[], modelScoringOn: boolean): T[] {
  return modelScoringOn ? fields : fields.filter((field) => !isModelScoreField(field.key));
}
```
  `src/app/dashboard/leads/columns.tsx`, `ScoreCell`: keep the existing predictive rendering for `kind === "PREDICTIVE"`. Add the rule branch before it:
```tsx
function ScoreCell({ lead }: { lead: Lead }) {
    const display = leadScoreDisplay(lead);
    if (display.kind === "NONE") return <span className="text-muted-foreground">—</span>;
    if (display.kind === "RULE") {
        return (
            <Tooltip>
                <TooltipTrigger asChild>
                    <span className="tabular-nums" tabIndex={0}>{display.value}<span className="sr-only">, {display.label}</span></span>
                </TooltipTrigger>
                <TooltipContent>{display.label}</TooltipContent>
            </Tooltip>
        );
    }
    // Model score (only when model scoring is switched on) -- unchanged rendering below.
    const score = lead.predictiveScore!;
    …existing band/probability code, using display.value…
}
```
  Delete "· {confidence}% confidence" from the predictive tooltip. ML-5: "confidence" is a data-volume ratio, not confidence in this record. Update the comment above `ScoreCell` to describe both cases. If `Lead.score` is not typed as a number in `src/types/leads.ts`, type it `score?: number | null`.
  `src/app/dashboard/leads/[id]/page.tsx`:
  - `const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");` (import from `@/components/auth/feature-gate`).
  - Key facts Score: `{ label: "Score", value: (() => { const display = leadScoreDisplay(lead); return display.kind === "NONE" ? null : display.kind === "RULE" ? \`${display.value} (rules)\` : \`${display.value} · ${scoreBand?.label}\`; })() }`.
  - Render the "scoring" tab trigger (`:308`) and panel (`:384`) only when `modelScoringOn`. If the URL asks for `tab=scoring` while off, fall back to the default tab. Find how `tab` is read from the URL (near `:57`) and treat "scoring" as invalid when `!modelScoringOn`.
  `src/app/dashboard/opportunities/[id]/page.tsx`: the same for the tab. Key facts "Score" (`:261`) is shown only when `score?.winProbability != null`, which is already null when off. Leave it.
  `src/app/dashboard/opportunities/page.tsx`: include the `score` column only when `modelScoringOn` (filter the columns array, or set the column's `enableHiding`/visibility the way other optional columns are handled in this file). Wrap the filter fields: `withoutModelScoreFields([...], modelScoringOn)`.
  `src/app/dashboard/leads/page.tsx`: wrap the `FilterBuilder` fields array (`:388-398`) in `withoutModelScoreFields([...], modelScoringOn)`. Add `{ label: 'Score', key: 'score', type: 'number' }` if it is not there; `score` is already a server filter column, `leads-postgres.ts:73`. In the chip label map (`:343`) add `score: "Score"`.
  `src/app/dashboard/settings/automation/lead-scoring/page.tsx`:
  - `const modelScoringOn = useModuleEnabled('PREDICTIVE_SCORING');` and `const [activeSection, setActiveSection] = useState(modelScoringOn ? 'self-learning' : 'rules');`.
  - The mount effect (`:302-307`): always `fetchRules()`. Call `fetchSelfLearningSettings()`, `fetchModelVersions()` and `fetchFeatureCatalog()` only `if (modelScoringOn)`, with `modelScoringOn` in the dependency list.
  - `PageHeader` description → `modelScoringOn ? "Scoring rules and the learned model." : "Score leads with rules: each matching rule adds or takes away points (0–100)."`
  - Directly under the header, when `!modelScoringOn`:
```tsx
<Alert variant="info" className="mb-4">
    <Info />
    <AlertDescription>Model-based scoring is switched off while we improve it. Scores come from your rules below. Saved model settings and past model scores are kept.</AlertDescription>
</Alert>
```
  - Render the `TabsTrigger`s for "self-learning" and "features", and their `TabsContent`, only when `modelScoringOn`. If only "Rules" is left, hide the `TabsList` (`{modelScoringOn && <TabsList>…</TabsList>}`).
  - ML-8: delete the three controls that do nothing, permanently: **Objective** (`:517-531`), **Fallback Mode** (`:571-584`) and **Promotion Approval** (`:585-597`). Keep their fields in the `SelfLearningSettings` type and the save body. The server keeps the stored values, and they come back as real controls when the ML fix implements them (audit ML-8 "Fix").
  `src/lib/settings-pages.ts:68`: remove `gate: { module: "PREDICTIVE_SCORING" }` and change the description to `"Scoring rules for leads."`.
- [ ] Step 4: run `npx vitest run tests/score-display.test.ts`. Expected: pass.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .` and `npm run lint:crm`. Manual checklist with `MODEL_SCORING_ENABLED` unset (desktop and 375 px, keyboard and screen reader per 27_UI_DESIGN_STANDARD.md):
  1. Leads list: the Score column shows rule scores (after A5-12's script). Tooltip "Rule score from your workspace's scoring rules". No band dot. Sorting works.
  2. Lead page: Key facts "Score: 30 (rules)"; no Scoring tab. Opening `?tab=scoring` lands on Activity.
  3. Opportunities list: no Score column. Opportunity page: no Scoring tab.
  4. Filter pickers on Leads and Opportunities: no Score band, confidence, likelihood or stall risk options. "Score" (number) works.
  5. Settings › Automation › Lead scoring as a tenant admin and as a platform admin: info note, Rules only, no network 403s in the console. "Recompute All" works.
  6. With `MODEL_SCORING_ENABLED=true` and a restart: everything returns, except the Objective, Fallback Mode and Promotion Approval controls, which stay removed.

### Task A5-14: Remove the remaining places that offer model-score data  (fixes: owner decision; ML-5 (duplicate risk, suggested close date, confidence))
**Why:** Smaller surfaces still offer model-score fields or show results computed from them:
- conditions in smart views, automations, recommended actions and call scripts;
- the "Predictive Scoring" dashboard widget;
- the "Predictive Score" object in the custom report builder;
- the AI assistant's "Explain predictive score";
- the "Scoring Quality" inbuilt report.

With the data hidden (A5-11) these either show zeros or offer choices that match nothing. ML-5's "Duplicate risk" (25 points per missing email or phone) and "Suggested close date" (today + 21 days) disappear with them.

**Files:**
- Modify `src/components/views/smart-view-fields.ts` (`:66-67`, `:88-…`): the predictive entries.
- Modify `src/app/dashboard/automations-v2/[id]/builder-shared.tsx` (`:79-85`, `:95-97`).
- Modify `src/app/dashboard/settings/automation/recommended-actions/page.tsx` (`:69-71`, `:78-80`).
- Modify `src/app/dashboard/settings/calling/scripts/page.tsx` (`:47`).
- Modify `src/components/dashboard/dashboard-manager.tsx` (`:969-980`, the `predictive_scoring` source).
- Modify `src/lib/server/crm.ts` (`getPredictiveScoringWidgetData`, `:1144`).
- Modify `src/lib/server/reporting-query.ts` (`getReportQueryCatalog`, `:234-243`).
- Modify `src/components/ai/ai-assistant-panel.tsx` (`:36`) and `src/lib/server/ai-assistant.ts` (`explainPredictiveScore`, `:707-709`).
- Modify `src/lib/server/inbuilt-reports.ts` (the `scoring_quality` entry, `:1297-1303`).
- Create `tests/model-score-surfaces.test.ts`.

**Interfaces:**
- Consumes: `isModelScoringEnabled()` on the server; `withoutModelScoreFields(fields, modelScoringOn)` and `useModuleEnabled("PREDICTIVE_SCORING")` in the browser (A5-13). Where a field list is a module-level constant, filter it at render time inside the component, not at module level, because the hook is needed.
- Server, while off:
  - `getReportQueryCatalog()` omits `recordScore`;
  - `getPredictiveScoringWidgetData` returns the widget's empty shape;
  - `explainPredictiveScore` throws `Error("MODULE_DISABLED:PREDICTIVE_SCORING")`, which `/api/ai/assist` maps through `serverError`. Check that route's catch and add `if (error.message.startsWith("MODULE_DISABLED")) return forbidden("Model scoring is switched off.")` if `serverError` doesn't already cover it;
  - the inbuilt reports list omits `scoring_quality`.

- [ ] Step 1: failing test. Create `tests/model-score-surfaces.test.ts`:
```ts
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: vi.fn(async () => null), execute: vi.fn(), queryAsSystem: vi.fn(async () => []), queryOneAsSystem: vi.fn(async () => null), executeAsSystem: vi.fn() }));

afterEach(() => vi.unstubAllEnvs());

describe("model-score surfaces follow the switch", () => {
  it("leaves the Predictive Score object out of the report catalog while off", async () => {
    const { getReportQueryCatalog } = await import("@/lib/server/reporting-query");
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    expect(getReportQueryCatalog()).not.toHaveProperty("recordScore");
    vi.stubEnv("MODEL_SCORING_ENABLED", "true");
    expect(getReportQueryCatalog()).toHaveProperty("recordScore");
  });

  it("refuses 'explain predictive score' while off", async () => {
    vi.stubEnv("MODEL_SCORING_ENABLED", "");
    const { explainPredictiveScore } = await import("@/lib/server/ai-assistant");
    await expect(explainPredictiveScore({ id: "u", tenantId: "t" } as any, "LEAD", "lead-1")).rejects.toThrow("MODULE_DISABLED:PREDICTIVE_SCORING");
  });
});
```
  (If importing `reporting-query` or `ai-assistant` pulls in modules that fail without more mocks, copy the `vi.mock` lines from `tests/reports-dashboards-postgres.test.ts` and `tests/ai-assistant.test.ts`.)
- [ ] Step 2: run `npx vitest run tests/model-score-surfaces.test.ts`. Expected failures: `recordScore` is present while off, and `explainPredictiveScore` doesn't throw that error (it fails differently or resolves).
- [ ] Step 3: implementation (import `isModelScoringEnabled` from `@/lib/server/platform-modules` on the server, and `useModuleEnabled` plus `withoutModelScoreFields` in the browser):
  - `reporting-query.ts` `getReportQueryCatalog`: add `.filter(([object]) => object !== "recordScore" || isModelScoringEnabled())`.
  - `crm.ts` `getPredictiveScoringWidgetData`: as the first line, `if (!isModelScoringEnabled()) return widgetType === "STAT" ? { value: 0 } : { data: [] };`. **Before writing it, read the function's existing return statements and return the same shapes with empty data.** In `dashboard-manager.tsx`, show the `predictive_scoring` source only when `useModuleEnabled("PREDICTIVE_SCORING")`. Existing widgets of that type keep rendering, empty. Add "Model scoring is switched off" as the widget's empty-state text if the widget renderer supports a message.
  - `ai-assistant.ts` `explainPredictiveScore`: first line `if (!isModelScoringEnabled()) throw new Error("MODULE_DISABLED:PREDICTIVE_SCORING");`. In `ai-assistant-panel.tsx`, hide the `explain_predictive_score` action when `!useModuleEnabled("PREDICTIVE_SCORING")`.
  - `inbuilt-reports.ts`: return the `scoring_quality` entry only when `isModelScoringEnabled()`. Use `...(isModelScoringEnabled() ? [{ key: "scoring_quality", … }] : [])` in the array.
  - Condition and field pickers: wrap each list with `withoutModelScoreFields(list, modelScoringOn)` inside the component:
    - `smart-view-fields.ts` exports static lists, so filter where the component reads them;
    - `builder-shared.tsx` (automation conditions);
    - `recommended-actions/page.tsx` (NBA eligibility conditions);
    - `calling/scripts/page.tsx`.

    Existing automations, NBA rules and call scripts that already use a `predictiveScore.*` condition keep it: the record's `predictiveScore` is now `null`, so the condition is false. That is "matches nothing", consistent with list filters. Show those saved conditions read-only with the label "Model score (switched off)" if the condition editor would otherwise show a blank field. Check how an unknown key renders before deciding.
- [ ] Step 4: run `npx vitest run tests/model-score-surfaces.test.ts tests/reports-dashboards-postgres.test.ts tests/ai-assistant.test.ts tests/inbuilt-reports-postgres.test.ts`. Expected: pass. Those three existing files may need the `vi.stubEnv("MODEL_SCORING_ENABLED", "true")` described in A5-11 Step 4 if they assert on the predictive object, widget or report.
- [ ] Step 5: Verify. Run `npx tsc --noEmit -p .`, `npm run lint:crm` and `npm run test`. Run `/usr/bin/grep -rln "predictiveScore\.\|predictiveScoreBand\|Predictive Scor" src/app src/components`: every remaining hit should be gated by `useModuleEnabled("PREDICTIVE_SCORING")` or `withoutModelScoreFields`. Manual checklist with the switch off:
  - The Smart view condition picker, the automation builder conditions, Recommended actions eligibility and Call script conditions show no score band, probability, confidence, duplicate-risk, stale-risk or close-risk fields.
  - Dashboard › Add widget has no "Predictive Scoring" source.
  - Reports › Custom report builder has no "Predictive Score" object.
  - The AI assistant panel has no "Explain predictive score".
  - Inbuilt reports have no "Scoring Quality".

---

## Module smoke-test expectations (summary of the changes made in A5-8/A5-9)
- `scripts/tenant-provisioning-smoke.ts`: still expects **29** catalogue modules. It now also expects COUNSELING, QUALITY_MANAGEMENT, DEVOPS_OPS and VOICE_BOT to be `DISABLED`, TELEPHONY `ENABLED`, and a `MODULE_NOT_AVAILABLE` refusal for `modules: { COUNSELING: true }`.
- `scripts/module-switches-smoke.ts`: step 5 now **enables VOICE_BOT first**, then checks that Telephony can't be switched off. It still disables VOICE_BOT before TELEPHONY, and adds "COUNSELING can't be switched on". The temporary tenant there has no entitlement rows, so it no longer depends on the "no row = on" default.
- `scripts/module-health-smoke.ts`: unchanged; QUALITY_MANAGEMENT still reads `NOT_AVAILABLE`. `scripts/ui-module-health-smoke.cjs`: update the text if it looks for "Not built yet" (the badge now says "Not available", A5-10).
- New `scripts/module-defaults-smoke.ts` (migration 0161) and the one-time `scripts/recompute-rule-scores.ts`.

## Decisions needed from the owner

1. **Voice bots on the tenant Modules page.** Options: (a) hide it from tenant admins unless their workspace already has it; (b) show it as "Not included" with a "Request" button. *Recommendation: (a).* You said it is not offered at launch, and a Request button is an offer. A5-8 is written for (a). For (b), remove `VOICE_BOT` from `OFF_BY_DEFAULT_MODULE_KEYS`'s use in `isModuleShownToTenant` only.
2. **Existing workspaces that already built a voice bot.** Options: (a) keep Voice bots on for them; (b) switch it off everywhere. *Recommendation: (a)*, as written in migration 0161. Their bots, numbers and call history keep working. Only workspaces that never created a bot are switched off.
3. **Saved views, journeys, automations and recommended-action rules that filter on a model score** ("Score band = Hot" and similar). While model scoring is off, options: (a) the condition matches nothing; (b) the condition is ignored; (c) block those items until edited. *Recommendation: (a)*, as built in A5-11/A5-14. (b) would silently widen a journey or automation to every lead, for example messaging all leads instead of hot ones. Before release, run `select id, name from "SavedView" where filters::text like '%predictive%'` (and the same on automations, NBA rules and journeys) so customer success can tell the 2–3 launch customers which items to change to "Score".
4. **When someone else changed the record while you were editing it. Answered 2026-12-03 (owner decision 25).**
   > **Amended after owner decision 25:** last save wins, but only for the fields each person changed. No "changed by someone else" refusal, no `expectedUpdatedAt`, no 409, no reload UI. A5-3/A5-4 write only the fields sent and read the row `for update` (correct audit diff and stage history); A5-5 makes the edit form send only changed fields.
5. **Export approval rules for Reports and Forms.** A report's or form's columns can't be known cheaply. Options: (a) any rule for that module makes every export of it wait for approval, scheduled report deliveries included; (b) ignore rules for those two modules. *Recommendation: (a)*, as written in A5-2. It is the safe reading of an admin's "this field needs approval". Admins who don't want it can delete the rule.
6. **Audit-log export for non-admins.** Options: (a) admins only; (b) non-admins may export their own entries, which is what the screen shows them. *Recommendation: (a) for phase A* (A5-1). Simpler, and nobody has asked for (b).
7. **Rule score when a workspace has no scoring rules.** After A5-12 every lead shows 0. Options: (a) leave it at 0 and set up a starter rule set during sales-led onboarding; (b) hide the Score column when there are no active rules. *Recommendation: (a)*, plus an education starter set (for example: website/enquiry form +20, phone set +20, email set +10, status Lost −100), agreed with the customer at onboarding.

## Risks / notes for the executor

- **Other planners touch the same files.** `src/app/platform-admin/security-policies/page.tsx` is shared with the IP-restrictions work (same card as the audit-logging switch, A5-7). If both switches go, delete the card. `src/lib/server/exports.ts` and `src/lib/server/http.ts` may be edited by security planners: rebase carefully, because `serverError` gets one new branch here (A5-8 `MODULE_NOT_AVAILABLE`; A5-3's `STALE_RECORD` branches were dropped after owner decision 25). Spam protection (SEC-13) is not touched here.
- **Default-off switch and existing tests.** `MODEL_SCORING_ENABLED` is unset in the test environment, so model scoring is off in every test. A5-11 Step 4 lists the test files that may need `vi.stubEnv("MODEL_SCORING_ENABLED", "true")`. Only add the stub; never change their assertions to make them pass.
- **Release checklist for this section, in order:**
  1. Deploy with `MODEL_SCORING_ENABLED` unset or `false`.
  2. Apply migration 0161.
  3. Run `npx tsx scripts/recompute-rule-scores.ts` once, which replaces model-written `Lead.score` values.
  4. Optionally stop the `ml-service` container; nothing calls it while the switch is off.
  5. Tell the launch customers about the Score change (use the plain-words text in A5-13).
- **Stored data is kept.** No migration or script deletes `RecordScore`, `RecordScoreHistory`, `ScoringModelVersion` or `ScoringSettings`. Turning the switch on restores the old screens with the old data. That data may be weeks stale by then, so plan a recompute when the ML fix ships.
- **`Lead.score` now changes on every lead create and update** (A5-12). Automations on `LEAD_UPDATED` see the new score, which is the intended behaviour. Changing a scoring rule still needs "Recompute All" for existing leads, as today.
- **The rule recompute no longer bumps `updatedAt`** (A5-12). Lists sorted by "Updated" no longer jump after a recompute. That is intended, but mention it in the release notes.
- **Same field changed by two people (decision 25).** The later save silently wins for that field, and the audit log shows both changes in order. Nobody is told. If reps complain, a conflict check (`expectedUpdatedAt` → 409 and a reload button) can be added later without changing the partial-update code.
- **Lists sort by the rule score.** The "Score" sort already orders by `Lead.score` (`leads-postgres.ts:324-333`). Before this change the column displayed the model probability while sorting by `Lead.score`; now display and sort agree.
- **Exports that used to work may now fail.** Requests already queued or waiting for approval from people who are no longer allowed become `FAILED` with "Your role can no longer export this data." That is intended (A5-1). `isTenantAdmin` is true for any role with record access "ALL" (`auth-admin-postgres.ts:345`). So "admin only" exports, which are the audit log, partners and payouts, are open to every ALL-access role. That is outside this section, but worth reviewing with the role-model work.
- **Not in this section, noticed while reading:** `PATCH /api/settings/general` (workspace name, time zone, currency) uses `requireInternalUser`, so any internal user can change workspace settings (`src/app/api/settings/general/route.ts:22-25`). Changing the **workspace** currency also relabels every amount without converting it, the same problem as UX-63 at workspace level. Both are for the admin/settings planner. The minimum fix is `requireTenantAdmin`, plus a warning on the currency field: "Amounts are not converted".
- **Import cycles.** `exports.ts` now imports `activities-postgres.ts` and (dynamically) `payouts.ts`. `leads-postgres.ts` imports `lead-rule-score.ts`, which only imports `db/query`, so it is safe. Run `npx tsc --noEmit -p .` and the full test suite after A5-1 to catch an import-order problem early.
- **The Predictive Scoring module stays in the catalogue** (still 29 modules). Its stored per-workspace entitlement is untouched; it is just `PLATFORM_OFF` while the switch is off. Platform admins can still change that entitlement, and the change takes effect when the switch is turned on.
