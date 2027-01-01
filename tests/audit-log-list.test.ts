import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("@/lib/db/query", () => db);

import { AUDIT_COUNT_LIMIT, listAuditLogOptions, listAuditLogPage } from "@/lib/server/audit-log-list";

const admin = { id: "admin-1", tenantId: "t1", isTenantAdmin: true };
const rep = { id: "rep-1", tenantId: "t1", isTenantAdmin: false };
const row = { id: "a1", action: "UPDATE", entityType: "LEAD", entityId: "l1", before: { name: "Old" }, after: { name: "Rohan" }, diff: null, metadata: null, userId: "u1", userName: "Ananya", userEmail: "a@example.com", reviewStatus: "UNREVIEWED", currentName: "Now" };

beforeEach(() => { db.query.mockReset().mockResolvedValue([]); });

describe("listAuditLogPage", () => {
  it("returns one page with names and a total", async () => {
    db.query.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ count: 60 }]);
    const page = await listAuditLogPage(admin, { page: 3, pageSize: 25 });
    expect(page).toMatchObject({ total: 60, totalIsCapped: false, page: 3, pageSize: 25 });
    expect(page.data[0]).toMatchObject({ recordName: "Rohan", user: { name: "Ananya" } });
    expect(db.query.mock.calls[0][1]).toEqual(["t1", 25, 50]);
  });

  it("gives an admin the names behind the IDs in a change, of people and setup only", async () => {
    const [known, unknown] = ["0d3c1f8e-5a1b-4c39-9d7e-1a2b3c4d5e6f", "1d3c1f8e-5a1b-4c39-9d7e-1a2b3c4d5e6f"];
    const moved = { ...row, before: { ownerId: known }, after: { ownerId: unknown } };
    db.query.mockResolvedValueOnce([moved]).mockResolvedValueOnce([{ count: 1 }]).mockResolvedValueOnce([{ id: known, name: "Dev" }]);
    expect((await listAuditLogPage(admin)).data[0]).toMatchObject({ names: { [known]: "Dev" } });
    const [sql, values] = db.query.mock.calls[2];
    expect(values).toEqual(["t1", [known, unknown]]);
    expect(sql).not.toMatch(/"(Lead|Opportunity|Case)"/);
    db.query.mockClear().mockResolvedValueOnce([moved]).mockResolvedValueOnce([{ count: 1 }]);
    await listAuditLogPage(rep);
    expect(db.query).toHaveBeenCalledTimes(2);
  });

  it("falls back to the record's current name", async () => {
    db.query.mockResolvedValueOnce([{ ...row, before: null, after: null }]).mockResolvedValueOnce([{ count: 1 }]);
    expect((await listAuditLogPage(admin)).data[0].recordName).toBe("Now");
  });

  it("gives a non-admin only their own entries and doesn't look names up", async () => {
    await listAuditLogPage(rep, { userId: "someone-else" });
    const [sql, values] = db.query.mock.calls[0];
    expect(values).toContain("rep-1");
    expect(values).not.toContain("someone-else");
    expect(sql).toContain('null as "currentName"');
  });

  it("filters by several stored spellings and an exclusive end", async () => {
    await listAuditLogPage(admin, { entityTypes: ["LEAD", "Lead"], actions: ["UPDATE"], dateBefore: "2026-12-24T00:00:00Z" });
    const [sql, values] = db.query.mock.calls[0];
    expect(sql).toContain('a."entityType" = any(');
    expect(sql).toContain('a."createdAt" < ');
    expect(values).toEqual(["t1", ["UPDATE"], ["LEAD", "Lead"], "2026-12-24T00:00:00Z", 25, 0]);
  });

  it("limits the page size and says when the count stopped", async () => {
    db.query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ count: AUDIT_COUNT_LIMIT }]);
    const page = await listAuditLogPage(admin, { pageSize: 5000, page: 99999 });
    expect(page).toMatchObject({ pageSize: 100, page: 100, totalIsCapped: true });
  });
});

describe("listAuditLogOptions", () => {
  it("lists people only for an admin", async () => {
    db.query.mockResolvedValueOnce([{ action: "UPDATE", entityType: "LEAD" }, { action: "UPDATE", entityType: "TASK" }]).mockResolvedValueOnce([{ id: "u1", name: null, email: "a@example.com" }]);
    expect(await listAuditLogOptions(admin)).toEqual({ people: [{ id: "u1", name: "a@example.com" }], actions: ["UPDATE"], entityTypes: ["LEAD", "TASK"], keptForDays: null });
    db.query.mockReset().mockResolvedValue([]);
    expect((await listAuditLogOptions(rep)).people).toEqual([]);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  // ENT-05 (1 Jan 2027): a workspace admin sees how long the log is kept, and nothing else of the retention settings.
  it("tells only an admin how long the log is kept", async () => {
    db.query.mockImplementation(async (sql: string) => (sql.includes("DataRetentionPolicy") ? [{ days: 400 }] : []));
    expect((await listAuditLogOptions(admin)).keptForDays).toBe(400);
    const [sql, values] = db.query.mock.calls.find(([text]) => text.includes("DataRetentionPolicy"))!;
    expect(values).toEqual(["t1"]);
    expect(sql).not.toMatch(/\*|lead|opportunity|activity|deletedRecords|marketplace/i);
    db.query.mockClear();
    expect(await listAuditLogOptions(rep)).not.toHaveProperty("keptForDays");
    expect(db.query.mock.calls.some(([text]) => text.includes("DataRetentionPolicy"))).toBe(false);
  });
});
