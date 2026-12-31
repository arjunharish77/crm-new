import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Permissions audit, 16 Dec 2026 (owner decisions): template action checkboxes are enforced; global
// search, owner changes and notes follow module levels and field rules; a lead or opportunity a
// signed-in user creates in the CRM is owned by them (assignment rules don't override it).

const { queryMock, queryOneMock } = vi.hoisted(() => ({ queryMock: vi.fn(), queryOneMock: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, execute: vi.fn() }));

import { canUseModule, effectiveModuleLevels } from "@/lib/module-access";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { applyActivityScopeClause } from "@/lib/repositories/activities-postgres";
import { deniedTypeIds, hasTemplateActions, templateActionSetting, templateAllows, templateDeniedMessage } from "@/lib/template-actions";
import { assertCanChangeOwner, assertCanWriteNotes, assertLeadAction, assertOpportunityRecordsAction, assertTypedAction } from "@/lib/server/template-access";
import { AccessDeniedError } from "@/lib/server/module-access-error";

const tpl = (actions: Record<string, Record<string, boolean>>, extra: Record<string, unknown> = {}) => ({ permissions: { actions, ...extra } });
const user = (templates: any[], extra: Record<string, unknown> = {}) => ({ id: "u1", tenantId: "t1", permissionTemplates: templates, ...extra });

describe("template action rules", () => {
  it("leaves a scope no template configured unlimited", () => {
    const rep = user([tpl({ "opportunity:type-a": { view: true } })]);
    expect(templateActionSetting(rep, "lead", "delete")).toBeNull();
    expect(templateAllows(rep, "leads", "delete")).toBe(true);
    expect(templateAllows({ id: "u", tenantId: "t" } as any, "leads", "export")).toBe(true);
  });

  it("allows only the ticked actions once a scope is configured", () => {
    const rep = user([tpl({ lead: { view: true, edit: true } })]);
    expect(templateAllows(rep, "leads", "view")).toBe(true);
    expect(templateAllows(rep, "leads", "edit")).toBe(true);
    for (const action of ["create", "delete", "import", "export"] as const) expect(templateAllows(rep, "leads", action)).toBe(false);
  });

  it("treats a scope whose saved checkboxes are all false as configured (nothing allowed)", () => {
    const rep = user([tpl({ lead: { view: false } })]);
    expect(templateAllows(rep, "leads", "view")).toBe(false);
    expect(templateAllows(rep, "leads", "create")).toBe(false);
  });

  it("applies templates in order: the last one that sets an action wins", () => {
    const rep = user([tpl({ lead: { view: true, delete: true } }), tpl({ lead: { delete: false } })]);
    expect(templateAllows(rep, "leads", "delete")).toBe(false);
    expect(templateAllows(rep, "leads", "view")).toBe(true);
    const reversed = user([tpl({ lead: { delete: false } }), tpl({ lead: { delete: true } })]);
    expect(templateAllows(reversed, "leads", "delete")).toBe(true);
  });

  it("never limits tenant or platform admins", () => {
    const templates = [tpl({ lead: { view: false } })];
    expect(templateAllows(user(templates, { isTenantAdmin: true }), "leads", "view")).toBe(true);
    expect(templateAllows(user(templates, { isPlatformAdmin: true }), "leads", "delete")).toBe(true);
    expect(hasTemplateActions(user(templates, { isTenantAdmin: true }))).toBe(false);
  });

  it("is per opportunity / activity type", () => {
    const rep = user([tpl({ "opportunity:type-a": { view: true }, "activity:call": { view: true, create: true } })]);
    expect(templateAllows(rep, "opportunities", "create", "type-a")).toBe(false);
    expect(templateAllows(rep, "opportunities", "create", "type-b")).toBe(true);
    expect(templateAllows(rep, "activities", "create", "call")).toBe(true);
    expect(templateAllows(rep, "activities", "delete", "call")).toBe(false);
    expect(templateAllows(rep, "opportunities", "create", null)).toBe(true);
  });

  it("lists the types whose action isn't allowed", () => {
    const rep = user([tpl({ "opportunity:type-a": { view: false }, "opportunity:type-b": { view: true }, "activity:meeting": { create: true } })]);
    expect(deniedTypeIds(rep, "opportunities", "view")).toEqual(["type-a"]);
    expect(deniedTypeIds(rep, "activities", "view")).toEqual(["meeting"]);
    expect(deniedTypeIds(user([]), "opportunities", "view")).toEqual([]);
  });

  it("says plainly what was refused", () => {
    expect(templateDeniedMessage("leads", "delete")).toBe("Your access doesn't allow deleting leads. Ask an admin if you need it.");
    expect(templateDeniedMessage("opportunities", "create", "Admissions")).toBe("Your access doesn't allow creating Admissions opportunities. Ask an admin if you need it.");
    expect(templateDeniedMessage("activities", "export")).toContain("this type of activity");
  });
});

describe("template Lead View closes the Leads module", () => {
  it("sets Leads to none when the template doesn't allow viewing leads", () => {
    const rep = user([tpl({ lead: { create: true } })]);
    expect(effectiveModuleLevels(rep).leads).toBe("none");
    expect(canUseModule(rep, "leads", "read")).toBe(false);
    expect(canUseModule(user([tpl({ lead: { view: true } })]), "leads", "read")).toBe(true);
  });
});

describe("records of types the user can't view are left out", () => {
  const rep = user([tpl({ "opportunity:type-a": { view: false }, "activity:meeting": { view: false } })]);

  it("opportunity scope excludes hidden types, even for All records access", () => {
    const clauses: string[] = [];
    const values: unknown[] = ["t1"];
    applyRecordScopeClause(clauses, values, { ...rep, role: { permissions: { recordAccess: "ALL" } } }, "OPPORTUNITY", 1, "o");
    expect(clauses).toEqual(['(o."opportunityTypeId" is null or o."opportunityTypeId"::text <> all($2::text[]))']);
    expect(values).toEqual(["t1", ["type-a"]]);
  });

  it("lead scope is unaffected by opportunity types", () => {
    const clauses: string[] = [];
    applyRecordScopeClause(clauses, ["t1"], rep, "LEAD", 1);
    expect(clauses).toEqual([]);
  });

  it("activity scope excludes hidden activity types", () => {
    const clauses: string[] = [];
    const values: unknown[] = ["t1"];
    applyActivityScopeClause(clauses, values, rep as any, 1);
    expect(clauses[0]).toBe('("Activity"."typeId" is null or "Activity"."typeId"::text <> all($2::text[]))');
    expect(values[1]).toEqual(["meeting"]);
  });
});

describe("server checks", () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
    queryOneMock.mockReset().mockResolvedValue(null);
  });

  it("refuses a lead action the template doesn't allow, with a 403-mapped error", () => {
    const rep = user([tpl({ lead: { view: true } })]);
    expect(() => assertLeadAction(rep, "delete")).toThrow(AccessDeniedError);
    expect(() => assertLeadAction(rep, "view")).not.toThrow();
  });

  it("checks opportunities against each record's type and names the type", async () => {
    const rep = user([tpl({ "opportunity:type-a": { view: true } })]);
    queryMock.mockResolvedValueOnce([{ typeId: "type-a" }]);
    queryOneMock.mockResolvedValueOnce({ name: "Admissions" });
    await expect(assertOpportunityRecordsAction(rep, "delete", ["opp-1"])).rejects.toMatchObject({ userMessage: "Your access doesn't allow deleting Admissions opportunities. Ask an admin if you need it." });
    await expect(assertTypedAction(rep, "opportunities", "create", ["type-b"])).resolves.toBeUndefined();
  });

  it("skips the database entirely when no template configures actions", async () => {
    await assertOpportunityRecordsAction(user([]), "delete", ["opp-1"]);
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("owner change needs Create and edit on the module, the template's Edit, and a writable Owner field", async () => {
    const viewOnly = { id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "read" } } } };
    await expect(assertCanChangeOwner(viewOnly, "LEAD", ["l1"])).rejects.toBeInstanceOf(AccessDeniedError);
    const readOnlyOwner = { id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "write" }, fieldPermissions: { leads: { ownerId: "readonly" } } } } };
    await expect(assertCanChangeOwner(readOnlyOwner, "LEAD", ["l1"])).rejects.toBeInstanceOf(AccessDeniedError);
    const noEdit = user([tpl({ lead: { view: true } })], { role: { permissions: { modules: { leads: "write" } } } });
    await expect(assertCanChangeOwner(noEdit, "LEAD", ["l1"])).rejects.toBeInstanceOf(AccessDeniedError);
    const allowed = { id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "write" } } } };
    await expect(assertCanChangeOwner(allowed, "LEAD", ["l1"])).resolves.toBeUndefined();
    await expect(assertCanChangeOwner({ ...viewOnly, isTenantAdmin: true }, "LEAD", ["l1"])).resolves.toBeUndefined();
  });

  it("a View only role can't write notes on that module's records", () => {
    const viewOnly = { id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "read" } } } };
    expect(() => assertCanWriteNotes(viewOnly, "LEAD")).toThrow(AccessDeniedError);
    expect(() => assertCanWriteNotes(viewOnly, "OPPORTUNITY")).not.toThrow();
  });
});

describe("global search follows module levels and field rules", () => {
  beforeEach(() => {
    queryMock.mockReset().mockResolvedValue([]);
  });

  it("doesn't search leads for a role with Leads set to No access", async () => {
    const { searchTenantData } = await import("@/lib/server/crm");
    const noLeads = { id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "none" } } } };
    const results = await searchTenantData(noLeads as any, "asha");
    expect(results.leads).toEqual([]);
    // Tasks look up their own lead's name (to take a hidden one out of the title); leads aren't searched.
    expect(queryMock.mock.calls.some((call) => /from "Lead" where/.test(String(call[0])))).toBe(false);
  });

  it("doesn't match or return a hidden phone or email", async () => {
    queryMock.mockImplementation(async (sql: string) => (String(sql).includes('from "Lead"') ? [{ id: "l1", name: "Asha", company: null, email: "asha@x.com", phone: "+919876543210" }] : []));
    const { searchTenantData } = await import("@/lib/server/crm");
    const masked = { id: "u1", tenantId: "t1", role: { permissions: { fieldPermissions: { leads: { phone: "hidden", email: "hidden" } } } } };
    const results = await searchTenantData(masked as any, "98765 43210");
    const leadSql = String(queryMock.mock.calls.find((call) => String(call[0]).includes('from "Lead"'))![0]);
    expect(leadSql).not.toContain("regexp_replace(coalesce(phone");
    expect(leadSql).not.toContain("email ilike");
    expect(results.leads[0].phone).toBeNull();
    expect(results.leads[0].email).toBeNull();
  });
});

describe("Export off for leads", () => {
  it("also refuses the lists that carry a lead's phone or email", async () => {
    const { tableExportDenial } = await import("@/lib/server/table-exports");
    const user = (exports: boolean) => ({ id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "full", integrations: "full" } } }, permissionTemplates: [{ permissions: { actions: { lead: { view: true, export: exports } } } }] });
    for (const table of ["CASES", "CALL_LOGS", "VOICE_BOT_CALLS"]) expect(await tableExportDenial(user(false), { table })).toBe("TEMPLATE:leads");
    expect(await tableExportDenial(user(true), { table: "CASES" })).toBeNull();
  });
});

describe("wiring", () => {
  const read = (path: string) => readFileSync(path, "utf8");

  it("lead routes check the template action", () => {
    expect(read("src/app/api/leads/route.ts")).toContain('assertLeadAction(user, "create")');
    expect(read("src/app/api/leads/[id]/route.ts")).toContain('assertLeadAction(user, "edit")');
    expect(read("src/app/api/leads/[id]/share/route.ts")).toContain('assertLeadAction(user, "edit")');
    expect(read("src/app/api/leads/bulk/route.ts")).toContain('assertLeadAction(user, "delete")');
    expect(read("src/app/api/leads/bulk/status/route.ts")).toContain('assertLeadAction(user, "edit")');
    expect(read("src/lib/server/contact-flags-http.ts")).toContain("await assertFlagEdit(user, entityType, [id])");
  });

  it("opportunity and activity routes check the record's type", () => {
    expect(read("src/app/api/opportunities/route.ts")).toContain('assertTypedAction(user, "opportunities", "create", [payload?.opportunityTypeId])');
    expect(read("src/app/api/opportunities/[id]/route.ts")).toContain('assertOpportunityRecordsAction(user, "edit", [id])');
    expect(read("src/app/api/opportunities/[id]/route.ts")).toContain('assertOpportunityRecordsAction(user, "delete", [id])');
    expect(read("src/app/api/opportunities/bulk/route.ts")).toContain('assertOpportunityRecordsAction(user, "delete", ids)');
    expect(read("src/app/api/activities/route.ts")).toContain('assertTypedAction(user, "activities", "create", [payload.typeId])');
    expect(read("src/app/api/activities/[id]/route.ts")).toContain('assertActivityRecordAction(user, "edit", id)');
  });

  it("owner changes, imports, exports and reports are checked", () => {
    expect(read("src/app/api/assignment/reassign/route.ts")).toContain("assertCanChangeOwner(user, body.entityType");
    expect(read("src/app/api/assignment/reassign/bulk/route.ts")).toContain("assertCanChangeOwner(user, body.entityType");
    expect(read("src/lib/server/crm.ts")).toContain("await assertImportRowAllowed(writer, importModule, payload, null)");
    expect(read("src/lib/server/exports.ts")).toContain('!templateAllows(user as any, "leads", "export")');
    expect(read("src/lib/server/reporting-query.ts")).toContain('deniedTypeIds(user as any, "opportunities", "view")');
    expect(read("src/lib/server/http.ts")).toContain("if (error instanceof AccessDeniedError) return forbidden(error.userMessage);");
  });

  it("the creator owns leads and opportunities made in the CRM, and the API keeps assignment rules", () => {
    expect(read("src/app/api/leads/route.ts")).toContain("creatorOwns: true");
    expect(read("src/app/api/opportunities/route.ts")).toContain("{ creatorOwns: true }");
    expect(read("src/lib/repositories/leads-postgres.ts")).toContain('givenOwner ? null : await distributeRecord(user, "LEAD"');
    expect(read("src/lib/repositories/opportunities-postgres.ts")).toContain('givenOwner ? null : await distributeRecord(user, "OPPORTUNITY"');
    for (const file of ["leads", "opportunities"]) expect(read(`src/lib/repositories/${file}-postgres.ts`)).toContain("const givenOwner = options.creatorOwns ? user.id : options.ownerId ?? null;");
    expect(read("src/lib/server/create-records.ts")).not.toContain("creatorOwns");
  });
});
