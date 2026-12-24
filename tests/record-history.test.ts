import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.hoisted(() => vi.fn());
const queryOneMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: queryOneMock, execute: vi.fn(), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/server/crm", () => ({ assertRecordVisibleForUser: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneSettings: vi.fn(async () => ({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" })), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ listLeadStatusesForTenant: vi.fn(async () => [{ key: "NEW", label: "New" }, { key: "CONTACTED", label: "Contacted" }]) }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ listOpportunityTypesForTenant: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/activities-postgres", () => ({ listActivityTypesForTenant: vi.fn(async () => []) }));

const getCaseMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/repositories/cases-postgres", () => ({ getCaseForTenant: getCaseMock }));

import { getRecordHistoryForUser, HISTORY_WINDOW } from "@/lib/server/record-history";
import { decodeFeedCursor } from "@/lib/server/record-feed";

const user = { id: "u1", tenantId: "t1", isTenantAdmin: true };
// Newest first, one second apart; each row by a different person so nothing groups unless asked.
const rows = (count: number, sameActorFrom = Infinity) => Array.from({ length: count }, (_, index) => ({
  id: `r${String(index).padStart(3, "0")}`, action: "UPDATE", entityType: "LEAD", entityId: "lead-1",
  before: null, after: null, diff: { name: { before: `n${index + 1}`, after: `n${index}` } }, metadata: null,
  userId: index >= sameActorFrom ? "same" : `u${index}`,
  createdAt: new Date(Date.UTC(2026, 11, 3, 9, 0, 0) - (index >= sameActorFrom ? sameActorFrom * 1000 + (index - sameActorFrom) * 20 : index * 1000)).toISOString(),
}));

function serve(list: any[]) {
  queryMock.mockImplementation(async (sql: string, values: unknown[] = []) => {
    const text = String(sql);
    if (text.includes('from "AuditLog"')) return list;
    // Every author has a name, so only rows by the same person group.
    if (text.includes('from "User"')) return (values[1] as string[]).map((id) => ({ id, name: `Person ${id}`, email: null }));
    return [];
  });
}

beforeEach(() => {
  queryMock.mockReset();
  queryOneMock.mockReset().mockResolvedValue(null);
});

describe("getRecordHistoryForUser", () => {
  it("returns at most 25 items and a cursor after the 25th", async () => {
    serve(rows(30));
    const page = await getRecordHistoryForUser(user, "LEAD", "lead-1", null);
    expect(page.items).toHaveLength(25);
    expect(page.items[0].changes[0]).toMatchObject({ label: "Name", before: "n1", after: "n0" });
    expect(decodeFeedCursor(page.nextCursor)).toMatchObject({ id: "r024" });
  });

  it("holds back a group that may continue past a full window", async () => {
    const list = rows(HISTORY_WINDOW, 20); // rows 20.. are one actor, 20 ms apart: one group running to the window's end
    serve(list);
    const page = await getRecordHistoryForUser(user, "LEAD", "lead-1", null);
    expect(page.items).toHaveLength(20);
    expect(decodeFeedCursor(page.nextCursor)).toMatchObject({ id: "r019" });
  });

  it("keeps reading older windows when the newest one has nothing to show", async () => {
    const hidden = rows(HISTORY_WINDOW).map((row) => ({ ...row, diff: { score: { before: 1, after: 2 } } }));
    const older = rows(3).map((row) => ({ ...row, id: `old${row.id}`, createdAt: new Date(Date.UTC(2026, 10, 1) - Number(row.id.slice(1)) * 1000).toISOString() }));
    let windows = 0;
    queryMock.mockImplementation(async (sql: string, values: unknown[] = []) => {
      const text = String(sql);
      if (text.includes('from "AuditLog"')) return windows++ === 0 ? hidden : older;
      if (text.includes('from "User"')) return (values[1] as string[]).map((id) => ({ id, name: `Person ${id}`, email: null }));
      return [];
    });
    const page = await getRecordHistoryForUser(user, "LEAD", "lead-1", null);
    expect(windows).toBe(2);
    expect(page.items).toHaveLength(3);
  });

  it("has no cursor at the end", async () => {
    serve(rows(3));
    const page = await getRecordHistoryForUser(user, "LEAD", "lead-1", null);
    expect(page.items).toHaveLength(3);
    expect(page.nextCursor).toBeNull();
  });

  it("reads after the cursor and uses the history index order", async () => {
    serve([]);
    const { encodeFeedCursor } = await import("@/lib/server/record-feed");
    await getRecordHistoryForUser(user, "LEAD", "lead-1", encodeFeedCursor({ at: "2026-12-03T09:00:00.000Z", id: "r010" }));
    const [sql, values] = queryMock.mock.calls.find((call) => String(call[0]).includes('from "AuditLog"'))!;
    expect(String(sql)).toContain('("createdAt", id) < ($4::timestamptz, $5)');
    expect(String(sql)).toContain('order by "createdAt" desc, id desc');
    expect(values).toEqual(["t1", "LEAD", "lead-1", "2026-12-03T09:00:00.000Z", "r010", HISTORY_WINDOW]);
  });
});

// Release review, 24 Dec 2026: the case routes refuse partner logins; a case's history must too.
describe("a case's history", () => {
  beforeEach(() => {
    getCaseMock.mockReset().mockResolvedValue({ id: "case-1", relatedLeadId: "lead-1" });
    serve([]);
  });

  it("is not for a partner login, even for a case about their own lead", async () => {
    for (const partner of [{ id: "p1", tenantId: "t1", isPartner: true }, { id: "p2", tenantId: "t1", role: { permissions: { isPartnerRole: true, recordAccess: "OWN" } } }]) {
      await expect(getRecordHistoryForUser(partner as any, "CASE", "case-1", null)).rejects.toThrow("HISTORY_NOT_FOUND");
    }
    expect(getCaseMock).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  it("is for the workspace's own people who can open the case", async () => {
    await expect(getRecordHistoryForUser({ id: "u2", tenantId: "t1", role: { permissions: { recordAccess: "OWN" } } } as any, "CASE", "case-1", null)).resolves.toMatchObject({ items: [] });
    expect(getCaseMock).toHaveBeenCalledTimes(1);
  });
});
