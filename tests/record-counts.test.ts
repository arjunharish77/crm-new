import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
const guard = vi.fn();
vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: vi.fn(async () => null), queryOneAsSystem: vi.fn(async () => null), queryAsSystem: vi.fn(async () => []), execute: vi.fn() }));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: guard }));
vi.mock("@/lib/server/entitlements", () => ({ assertFeatureEnabled: vi.fn(async () => undefined), isFeatureEnabledForTenant: vi.fn(async () => true) }));

import { moduleRequirementForRequest } from "@/lib/module-access";

// FE-09 (audit of January 2027): the numbers on the tabs of Tasks and Opportunities come from one call and one query each.
const read = (path: string) => readFileSync(path, "utf8");
const user = { id: "u1", tenantId: "t1", role: { permissions: { recordAccess: "ALL" } } };
const ask = (address: string) => new Request(`https://crm.example${address}`);

beforeEach(() => { queryMock.mockReset().mockResolvedValue([]); guard.mockReset().mockResolvedValue(user); });

describe("the pages", () => {
  for (const [name, path] of [["tasks", "src/app/dashboard/tasks/page.tsx"], ["opportunities", "src/app/dashboard/opportunities/page.tsx"]] as const) {
    it(`${name}: one call for all tab numbers, none per tab or type`, () => {
      const page = read(path);
      expect(page).toContain(`/${name}/counts?`);
      expect(page).not.toMatch(/limit: "1"|"limit", "1"/);
    });
  }
});

describe("GET /api/tasks/counts", () => {
  const counts = async (address: string) => (await import("@/app/api/tasks/counts/route")).GET(ask(address));

  it("asks the database once and gives every tab's number", async () => {
    queryMock.mockImplementation(async (sql: string) => (sql.includes('from "Task"') ? [{ open: 5, overdue: 2, today: 1, upcoming: 3, completed: 9, all: 15 }] : []));
    const response = await counts("/api/tasks/counts?ownerId=me&priority=HIGH&q=call&open=1&due=overdue");
    expect(await response.json()).toEqual({ open: 5, overdue: 2, today: 1, upcoming: 3, completed: 9, all: 15 });
    const asked = queryMock.mock.calls.filter(([sql]) => String(sql).includes('from "Task"'));
    expect(asked).toHaveLength(1);
    // The tab that is open narrows the list, never the numbers of the other tabs.
    expect(String(asked[0][0]).split(" where ").at(-1)).not.toMatch(/status|dueAt/);
    expect(asked[0][1]).toEqual(expect.arrayContaining(["t1", "HIGH", "u1", "%call%"]));
  });
  it("refuses a filter it can't read or doesn't know, as the list does", async () => {
    expect((await counts("/api/tasks/counts?filters=%7B")).status).toBe(400);
    const unknown = await counts(`/api/tasks/counts?filters=${encodeURIComponent(JSON.stringify([{ field: "salary", operator: "equals", value: "1" }]))}`);
    expect([unknown.status, (await unknown.json()).code]).toEqual([400, "FILTER_UNSUPPORTED"]);
    expect(queryMock).not.toHaveBeenCalled();
  });
  it("is for signed-in people whose role has Tasks", async () => {
    guard.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await counts("/api/tasks/counts")).status).toBe(401);
    expect(moduleRequirementForRequest("GET", "/api/tasks/counts")).toMatchObject({ module: { key: "tasks" }, need: "read" });
  });
});

describe("GET /api/opportunities/counts", () => {
  const counts = async (address: string) => (await import("@/app/api/opportunities/counts/route")).GET(ask(address));

  it("asks the database once: every tab's number, and the open ones of each type", async () => {
    queryMock.mockImplementation(async (sql: string) => (sql.includes('from "Opportunity"')
      ? [{ typeId: "a", outcome: "OPEN", count: 4 }, { typeId: "a", outcome: "WON", count: 1 }, { typeId: "b", outcome: "OPEN", count: 6 }, { typeId: "b", outcome: "LOST", count: 2 }] : []));
    expect(await (await counts("/api/opportunities/counts?q=asha")).json()).toEqual({ all: 13, OPEN: 10, WON: 1, LOST: 2, openByType: { a: 4, b: 6 } });
    expect(queryMock.mock.calls.filter(([sql]) => String(sql).includes('from "Opportunity"'))).toHaveLength(1);
  });
  it("refuses a filter it can't read or doesn't know, as the list does", async () => {
    expect((await counts("/api/opportunities/counts?filters=%7B")).status).toBe(400);
    expect((await counts(`/api/opportunities/counts?filters=${encodeURIComponent(JSON.stringify([{ field: "salary", operator: "equals", value: "1" }]))}`)).status).toBe(400);
    expect(queryMock).not.toHaveBeenCalled();
  });
  it("is for people whose role has Opportunities", () => {
    for (const path of ["/api/opportunities/counts", "/api/opportunities/board"]) expect(moduleRequirementForRequest("GET", path)).toMatchObject({ module: { key: "opportunities" }, need: "read" });
  });
});

describe("GET /api/opportunities/board", () => {
  const board = async (address: string) => (await import("@/app/api/opportunities/board/route")).GET(ask(address));
  it("needs a type, and refuses a place it didn't give out", async () => {
    expect((await board("/api/opportunities/board")).status).toBe(400);
    for (const after of ["x", Buffer.from('["",null,"yesterday","id"]').toString("base64url"), Buffer.from('["amount","1","2027-01-01 00:00:00+00","id"]').toString("base64url")]) {
      const response = await board(`/api/opportunities/board?opportunityTypeId=a&stage=s1&after=${after}`);
      expect([after, response.status]).toEqual([after, 400]);
    }
  });
});
