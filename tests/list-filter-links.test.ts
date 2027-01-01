import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<typeof import("@/lib/db/query")>()), query: db.query, queryOne: db.queryOne }));
vi.mock("@/lib/server/module-entitlements", async (original) => ({ ...(await original<typeof import("@/lib/server/module-entitlements")>()), assertModuleEnabled: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/server/date-format", async (original) => ({ ...(await original<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: vi.fn().mockResolvedValue("Asia/Dubai") }));

import { caseListNarrowed, caseListRequest, caseListUrlSearch, NO_CASE_FILTERS, parseCaseListUrl } from "@/components/cases/case-list-url";
import { duplicateNoticeText } from "@/components/leads/duplicate-lead-notice";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { listApplications } from "@/lib/repositories/applications-postgres";
import { listCasesForTenant } from "@/lib/repositories/cases-postgres";
import { leadListWhere } from "@/lib/repositories/leads-postgres";
import { opportunityListWhere } from "@/lib/repositories/opportunities-postgres";
import { checkDuplicateLead } from "@/lib/server/lead-duplicate-check";
import { listLeadSourcesForTenant } from "@/lib/server/lead-sources";

const staff: any = { id: "rep", tenantId: "t", role: { permissions: { recordAccess: "OWN" } } };
const manager: any = { ...staff, id: "manager", hasReports: true };
const all: any = { id: "all", tenantId: "t", role: { permissions: { recordAccess: "ALL" } } };
const admin: any = { id: "admin", tenantId: "t", isTenantAdmin: true };
const partner: any = { id: "p", tenantId: "t", isPartner: true, hasReports: true, role: { permissions: { isPartnerRole: true, recordAccess: "ALL" } } };
const group = (field: string, operator: string, value: unknown) => [{ logic: "AND" as const, conditions: [{ field, operator, value }] }] as any;

beforeEach(() => { db.query.mockReset().mockResolvedValue([]); db.queryOne.mockReset().mockResolvedValue(null); });

describe("owner's team filter", () => {
  it("is for admins, managers and people who see all records, never partners", () => {
    expect([staff, manager, all, admin, partner, null].map(canFilterByOwnerTeam)).toEqual([false, true, true, true, false, false]);
    expect(canFilterByOwnerTeam({ role: { permissions: { recordAccess: "TEAM" } } })).toBe(false);
  });

  it("only narrows: the person's own access stays in the condition", async () => {
    for (const [where, plain] of [[await leadListWhere(manager, group("ownerTeamId", "equals", "team-1")), await leadListWhere(manager, null)], [await opportunityListWhere(manager, group("ownerTeamId", "equals", "team-1")), await opportunityListWhere(manager, null)]]) {
      expect(where.sql.startsWith(plain.sql)).toBe(true);
      expect(where.sql.slice(plain.sql.length)).toMatch(/^ and .*"teamId"/);
      expect(where.values).toEqual([...plain.values, "team-1"]);
    }
  });

  it("matches nothing for someone who may not use it, instead of being ignored", async () => {
    for (const user of [staff, partner]) {
      for (const where of [await leadListWhere(user, group("ownerTeamId", "equals", "team-1")), await opportunityListWhere(user, group("ownerTeamId", "equals", "team-1"))]) {
        expect(where.sql).toMatch(/and \(?false\)?$/);
        expect(where.values).not.toContain("team-1");
      }
    }
  });
});

describe("closed date", () => {
  it("counts whole days in the workspace's time zone", async () => {
    const where = await opportunityListWhere(all, group("closedAt", "between", ["2026-12-10", "2026-12-11"]));
    expect(where.sql).toContain('"closedAt" >= ');
    expect(where.values.slice(-2).map((value) => new Date(value as string).toISOString())).toEqual(["2026-12-09T20:00:00.000Z", "2026-12-11T20:00:00.000Z"]);
  });
});

describe("cases list address", () => {
  it("reads every filter a report can link with and asks the server for the same", () => {
    const state = parseCaseListUrl("?status=s&priority=p&type=ty&queue=none&owner=me&team=tm&state=open&from=2026-12-01&to=2026-12-31");
    expect(caseListRequest(state)).toBe("/cases?page=1&limit=25&statusId=s&priorityId=p&queueId=none&typeId=ty&ownerId=me&teamId=tm&state=open&from=2026-12-01&to=2026-12-31");
    expect(caseListNarrowed(state)).toBe(true);
    expect(caseListUrlSearch("?state=open&owner=me&page=3&other=1", { ...NO_CASE_FILTERS })).toBe("?other=1");
  });

  it("ignores values it can't use", () => {
    expect(parseCaseListUrl("?state=all&from=yesterday&to=2026-1-1")).toMatchObject({ state: "", from: "", to: "" });
  });

  it("the server applies them, and refuses the team filter to staff", async () => {
    await listCasesForTenant(admin, { state: "closed", ownerId: "me", queueId: "none", teamId: "tm", createdFrom: "2026-12-10" });
    const [sql, values] = db.query.mock.calls.find(([text]) => text.includes('from "Case"'))!;
    for (const part of ['"closedAt" is not null', '"queueId" is null', '"ownerId" = $', 'owner."teamId"::text = $', '"createdAt" >= $']) expect(sql).toContain(part);
    expect(values).toEqual(expect.arrayContaining(["admin", "tm"]));
    db.query.mockClear();
    await listCasesForTenant(staff, { teamId: "tm" });
    const [own, ownValues] = db.query.mock.calls.find(([text]) => text.includes('from "Case"'))!;
    expect(own).toMatch(/and false order by/);
    expect(ownValues).not.toContain("tm");
  });
});

describe("applications of one record", () => {
  it("filters in the query, within the person's scope and before the limit, merged records included", async () => {
    await listApplications(admin, "", 1, { leadId: "lead-1", limit: 500 });
    const [sql, values] = db.query.mock.calls[0];
    expect(sql).toMatch(/a\."leadId" in \(\s*with recursive family/);
    expect(sql).toContain('"mergedIntoId" = family.id');
    expect(sql.indexOf("family")).toBeLessThan(sql.indexOf(" limit $"));
    expect(values).toContain("lead-1");
    expect(values.slice(-2)).toEqual([200, 0]);
    db.query.mockClear();
    await listApplications(admin, "", 1, { opportunityId: "opp-1" });
    expect(db.query.mock.calls[0][0]).toContain('a."opportunityId" in (');
  });
});

describe("lead sources", () => {
  it("only from leads the person can see; none when their permissions hide the field", async () => {
    db.query.mockResolvedValue([{ source: "Website", count: 3 }]);
    expect(await listLeadSourcesForTenant(staff)).toEqual(["Website"]);
    expect(db.query.mock.calls[0][0]).toContain('"ownerId" = $');
    db.query.mockClear();
    const hidden = { ...staff, role: { permissions: { recordAccess: "OWN", fieldPermissions: { leads: { source: "hidden" } } } } };
    expect(await listLeadSourcesForTenant(hidden)).toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("duplicate check while typing", () => {
  it("says only that there is one for a lead the person can't open", async () => {
    db.query.mockImplementation(async (sql: string) => (sql.includes('"DuplicateRule"') ? [{ name: "Same email", fields: ["email"], action: "BLOCK" }] : []));
    db.queryOne.mockImplementation(async (sql: string) => (sql.startsWith("select array[") ? { matched: [!sql.includes('"ownerId"')] } : null));
    const check = await checkDuplicateLead(staff, { name: "New", email: "sana@example.invalid" });
    expect(check).toMatchObject({ rules: [{ name: "Same email", blocks: true }], leads: [], hiddenMatch: true });
    expect(duplicateNoticeText(check)).toEqual({ title: "This lead already exists", lines: ["Your workspace doesn't allow this duplicate (rule “Same email”), so it can't be saved as it is.", "There is a matching lead you can't open."] });
  });

  it("asks nothing of the database about leads when there is nothing to compare", async () => {
    const check = await checkDuplicateLead(staff, { name: "New" });
    expect(check).toMatchObject({ rules: [], leads: [], hiddenMatch: false });
    expect(db.queryOne.mock.calls.every(([sql]) => !sql.includes('"Lead"'))).toBe(true);
  });

  it("the notice: a warning can still be saved, nothing found says nothing", () => {
    expect(duplicateNoticeText({ rules: [], leads: [], hiddenMatch: false })).toBeNull();
    expect(duplicateNoticeText({ rules: [{ name: "Same phone", blocks: false }], leads: [], hiddenMatch: true })!.lines[0]).toContain("You can still save it.");
  });
});
