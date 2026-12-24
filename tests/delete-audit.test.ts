import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn(), queryOneAsSystem: vi.fn() }));
vi.mock("@/lib/db/query", () => db);

import { writeDeleteAuditRows } from "@/lib/server/audit-write";

const user = { id: "u1", tenantId: "t1" };
const rows = (count: number) => Array.from({ length: count }, (_, index) => ({ entityId: `r${index}`, before: { name: `Lead ${index}` } }));

// UI review 23 Dec 2026: deleting leads left no line in the audit log.
describe("audit lines for deleted records", () => {
  beforeEach(() => { db.execute.mockReset().mockImplementation(async (_sql: string, values: unknown[]) => JSON.parse(values[5] as string).length); });

  it("writes one line for each record in a single insert, and nothing for none", async () => {
    await writeDeleteAuditRows(user as any, "LEAD", [], {} as any);
    expect(db.execute).not.toHaveBeenCalled();
    await writeDeleteAuditRows(user as any, "LEAD", rows(3), {} as any);
    expect(db.execute).toHaveBeenCalledTimes(1);
    const entries = JSON.parse(db.execute.mock.calls[0][1][5]);
    expect(entries.map((entry: any) => [entry.entityId, entry.reason])).toEqual([["r0", null], ["r1", null], ["r2", null]]);
  });

  it("flags a large delete once", async () => {
    await writeDeleteAuditRows(user as any, "LEAD", rows(21), {} as any);
    const reasons = JSON.parse(db.execute.mock.calls[0][1][5]).map((entry: any) => entry.reason).filter(Boolean);
    expect(reasons).toEqual(["21 records deleted at once"]);
  });

  it("fails, and so undoes the delete, when a line could not be written", async () => {
    db.execute.mockResolvedValue(0);
    await expect(writeDeleteAuditRows(user as any, "LEAD", rows(1), {} as any)).rejects.toThrow("AUDIT_ACTOR_SCOPE_INVALID");
  });
});
