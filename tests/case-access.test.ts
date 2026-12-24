import { beforeEach, describe, expect, it, vi } from "vitest";

// Who can open a case (owner decision, 23 Dec 2026): owner, queue members, people who can open
// the linked lead, admins. These run on a stub database; what the SQL returns was also checked
// against a real one.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn(), executeAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<object>()), ...db }));
vi.mock("@/lib/server/module-entitlements", async (original) => ({ ...(await original<object>()), assertModuleEnabled: vi.fn(), isModuleEnabledForTenant: vi.fn(async () => true), assertTenantModule: vi.fn() }));
const auth = vi.hoisted(() => ({ requireInternalUser: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
const files = vi.hoisted(() => ({ readPrivateFile: vi.fn(async () => Buffer.from("secret")), writePrivateFile: vi.fn() }));
vi.mock("@/lib/storage/file-storage", () => files);

import { applyCaseScopeClause, buildCaseWhere, canOpenEveryCase, caseAccessReasons } from "@/lib/server/case-access";
import { getCaseForTenant, listCasesForTenant, withCreatorAsOwnerIfUnreachable } from "@/lib/repositories/cases-postgres";

const role = (recordAccess?: string, modules: Record<string, unknown> = { leads: "write" }) => ({ permissions: { recordAccess, modules } });
const rep: any = { id: "rep", tenantId: "t1", teamId: null, role: role("OWN") };
const admin: any = { id: "boss", tenantId: "t1", isTenantAdmin: true, role: role("ALL", { admin: "full" }) };

/** Every $n in the SQL has a value, and every value is used. */
function placeholdersMatch(sql: string, values: unknown[]) {
  const used = new Set([...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])));
  expect([...used].sort((a, b) => a - b)).toEqual(values.map((_, index) => index + 1));
}

beforeEach(() => {
  for (const mock of Object.values(db)) mock.mockReset();
  db.query.mockResolvedValue([]);
  db.queryOne.mockResolvedValue(null);
  auth.requireInternalUser.mockReset().mockResolvedValue(rep);
  files.readPrivateFile.mockClear();
});

describe("case scope", () => {
  it("limits a person to their own cases, their queues and the leads they can open", () => {
    const where = buildCaseWhere(rep);
    expect(where.sql).toMatch(/^where "tenantId" = \$1 and \(/);
    expect(where.sql).toContain('"ownerId" = $2');
    expect(where.sql).toContain('from "CaseQueueMembership" member where member."tenantId" = $1 and member."userId" = $2');
    expect(where.sql).toContain('"relatedLeadId" in (');
    expect(where.sql).toContain('"RecordShare"');
    placeholdersMatch(where.sql, where.values);
  });

  it("follows merged leads to the lead that survived", () => {
    expect(buildCaseWhere(rep).sql).toContain('join visible_lead on merged."mergedIntoId" = visible_lead.id');
  });

  it("adds nothing for workspace and platform admins, and nobody is an admin through All records", () => {
    expect(buildCaseWhere(admin)).toEqual({ sql: 'where "tenantId" = $1', values: ["t1"] });
    expect(canOpenEveryCase({ id: "p", tenantId: "t1", isPlatformAdmin: true })).toBe(true);
    const allRecords: any = { ...rep, role: role("ALL") };
    expect(canOpenEveryCase(allRecords)).toBe(false);
    const where = buildCaseWhere(allRecords);
    expect(where.sql).toContain('"relatedLeadId" is not null');
    expect(where.sql).toContain('"ownerId" = $2');
  });

  it("leaves the lead out when the role or a template closes the Leads module", () => {
    for (const user of [{ ...rep, role: role("ALL", { leads: "none" }) }, { ...rep, permissionTemplates: [{ permissions: { actions: { lead: { view: false } } } }] }]) {
      const where = buildCaseWhere(user as any);
      expect(where.sql).not.toContain("relatedLeadId");
      placeholdersMatch(where.sql, where.values);
    }
  });

  it("returns nothing without a workspace, and numbers its placeholders after the caller's", () => {
    expect(buildCaseWhere({ ...rep, tenantId: null }).sql).toBe("where false");
    const clauses = ['c."tenantId" = $1', "c.id = $2"];
    const values: unknown[] = ["t1", "c1"];
    applyCaseScopeClause(clauses, values, rep, 1, "c");
    expect(clauses[2]).toContain('c."ownerId" = $3');
    placeholdersMatch(clauses.join(" and "), values);
  });

  it("gives the reasons a person can open a case", async () => {
    db.queryOne.mockImplementation(async (sql: string) => (sql.includes("CaseQueueMembership") ? { id: "m" } : null));
    expect(await caseAccessReasons(rep, { ownerId: "rep", queueId: "q1", relatedLeadId: "l1" })).toEqual({ admin: false, owner: true, manager: false, queue: true, lead: false });
  });
});

describe("case list and record", () => {
  it("scopes the page and the total alike", async () => {
    db.queryOne.mockResolvedValue({ count: 0 });
    await listCasesForTenant(rep, { statusId: "s1", q: "#42" });
    const page = db.query.mock.calls.find(([sql]) => sql.includes('from "Case" where'))!;
    const total = db.queryOne.mock.calls.find(([sql]) => sql.includes("count(*)"))!;
    for (const [sql, values] of [page, total]) {
      expect(sql).toContain('"CaseQueueMembership"');
      placeholdersMatch(sql, values);
    }
  });

  const listed = async (path: string) => {
    db.query.mockClear();
    db.queryOne.mockClear().mockResolvedValue({ count: 3 });
    const { GET } = await import("@/app/api/cases/route");
    expect((await GET(new Request(`http://localhost${path}`))).status).toBe(200);
    const page = db.query.mock.calls.find(([sql]) => sql.includes('from "Case" where'))!;
    const total = db.queryOne.mock.calls.find(([sql]) => sql.includes("count(*)"))!;
    for (const [sql, values] of [page, total]) placeholdersMatch(sql, values);
    return { page, total };
  };

  it("filters by leadId in the page and the total, with the case scope and only for a lead they can open", async () => {
    for (const [sql, values] of Object.values(await listed("/api/cases?leadId=l1&limit=200"))) {
      expect(sql).toContain('"CaseQueueMembership"');
      expect(sql).toMatch(/and "relatedLeadId" in \(\s*with recursive family/);
      expect(sql).toMatch(/select id from "Lead" where "tenantId" = \$\d+ and "mergedIntoId" is null and [^;]*"ownerId"[^;]* and id = \$\d+/);
      expect(values).toContain("l1");
    }
  });

  it("filters by opportunityId in the page and the total, with the case scope and only for an opportunity they can open", async () => {
    for (const [sql, values] of Object.values(await listed("/api/cases?opportunityId=o1&limit=200"))) {
      expect(sql).toContain('"CaseQueueMembership"');
      expect(sql).toMatch(/and "relatedOpportunityId" in \(\s*with recursive family/);
      expect(sql).toMatch(/select id from "Opportunity" where "tenantId" = \$\d+ and "mergedIntoId" is null and [^;]*"ownerId"[^;]* and id = \$\d+/);
      expect(values).toContain("o1");
    }
  });

  it("ignores blank record filters, and matches nothing when the role closes that module", async () => {
    expect((await listed("/api/cases?leadId=&opportunityId=%20")).page[0]).not.toContain("family");
    auth.requireInternalUser.mockResolvedValue({ ...rep, role: role("ALL", { leads: "none", opportunities: "none" }) });
    for (const param of ["leadId", "opportunityId"]) expect((await listed(`/api/cases?${param}=x`)).total[0]).toMatch(/ and false$/);
  });

  it("sorts by known columns only and survives a broken page number", async () => {
    await listCasesForTenant(admin, { sort: { id: "priorityId", desc: true }, page: Number.NaN, limit: Number.NaN });
    const [sql, values] = db.query.mock.calls.at(-1)!;
    expect(sql).toMatch(/order by \(select p\.level .* desc nulls last/);
    expect(values.slice(-2)).toEqual([25, 0]);
    for (const id of ["id; drop table x", "constructor"]) {
      await listCasesForTenant(admin, { sort: { id, desc: false } });
      expect(db.query.mock.calls.at(-1)![0]).toContain('order by "createdAt" desc, id limit');
    }
  });

  it("reads a record through the scope", async () => {
    expect(await getCaseForTenant(rep, "c1")).toBeNull();
    expect(db.queryOne.mock.calls[0][0]).toContain('"CaseQueueMembership"');
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("creating a case nobody else would see", () => {
  it("makes the creator its owner; an admin, a queue, an owner or an openable lead leave it alone", async () => {
    expect((await withCreatorAsOwnerIfUnreachable(rep, { subject: "x" })).ownerId).toBe("rep");
    expect((await withCreatorAsOwnerIfUnreachable(admin, { subject: "x" })).ownerId).toBeUndefined();
    expect((await withCreatorAsOwnerIfUnreachable(rep, { subject: "x", queueId: "q" })).ownerId).toBeUndefined();
    expect((await withCreatorAsOwnerIfUnreachable(rep, { subject: "x", ownerId: "someone" })).ownerId).toBe("someone");
    db.queryOne.mockResolvedValue({ id: "l1" });
    expect((await withCreatorAsOwnerIfUnreachable(rep, { subject: "x", relatedLeadId: "l1" })).ownerId).toBeUndefined();
  });
});

describe("every route for one case answers 404 when it isn't theirs", () => {
  const routes: Array<[string, "GET" | "POST" | "PATCH", () => Promise<any>, unknown?]> = [
    ["record", "GET", () => import("@/app/api/cases/[id]/route")],
    ["edit", "PATCH", () => import("@/app/api/cases/[id]/route"), { subject: "x" }],
    ["assign", "POST", () => import("@/app/api/cases/[id]/assign/route"), { newOwnerId: "rep", reason: "mine now" }],
    ["comment", "POST", () => import("@/app/api/cases/[id]/comments/route"), { body: "hi" }],
    ["files", "GET", () => import("@/app/api/cases/[id]/attachments/route")],
    ["attach", "POST", () => import("@/app/api/cases/[id]/attachments/route"), { filename: "a.txt", base64: "aGk=" }],
    ["pause", "POST", () => import("@/app/api/cases/[id]/sla/pause/route"), {}],
    ["resume", "POST", () => import("@/app/api/cases/[id]/sla/resume/route"), {}],
    ["macro", "POST", () => import("@/app/api/cases/[id]/apply-macro/route"), { macroId: "m1" }],
    ["articles", "GET", () => import("@/app/api/cases/[id]/suggested-articles/route")],
    ["history", "GET", () => import("@/app/api/cases/[id]/communication-history/route")],
  ];
  // The case exists in the workspace: a query without the scope finds it, one with the scope doesn't.
  const hiddenCase = (sql: string) => (sql.includes('from "Case"') && !sql.includes('"CaseQueueMembership"') ? { id: "c1", subject: "Hidden", tenantId: "t1" } : null);

  it.each(routes)("%s", async (_name, method, load, body) => {
    db.queryOne.mockImplementation(async (sql: string) => hiddenCase(sql));
    db.query.mockImplementation(async (sql: string) => (hiddenCase(sql) ? [hiddenCase(sql)] : []));
    const route = await load();
    const response = await route[method](new Request("http://localhost/api/cases/c1", { method, ...(body ? { body: JSON.stringify(body) } : {}) }), { params: Promise.resolve({ id: "c1" }) });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "USER_MESSAGE", message: "This case doesn't exist, or you don't have access to it." });
    expect(db.execute).not.toHaveBeenCalled();
    expect(files.writePrivateFile).not.toHaveBeenCalled();
  });

  it("download", async () => {
    db.queryOne.mockImplementation(async (sql: string) => (sql.includes('"CaseAttachment"') ? { caseId: "c1", filename: "a.pdf", storageDriver: "local", storageKey: "k" } : hiddenCase(sql)));
    const { GET } = await import("@/app/api/case-attachments/[id]/download/route");
    const response = await GET(new Request("http://localhost/api/case-attachments/a1/download"), { params: Promise.resolve({ id: "a1" }) });
    expect(response.status).toBe(404);
    expect(files.readPrivateFile).not.toHaveBeenCalled();
  });
});
