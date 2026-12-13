import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ discover: vi.fn(), ordinaryQuery: vi.fn(), transaction: vi.fn(), clientQuery: vi.fn(), notice: vi.fn(), enqueue: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: mocks.ordinaryQuery, queryAsSystem: mocks.discover, queryOne: vi.fn() }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: mocks.transaction }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: mocks.notice }));
vi.mock("@/lib/server/platform-alert-outbox", () => ({ enqueuePlatformAlert: mocks.enqueue }));
import { processModuleTrials } from "@/lib/server/module-entitlements";
const now = new Date("2026-12-11T00:00:00Z");
const candidate = { id: "trial-a", tenantId: "tenant-a", moduleKey: "PARTNERS" };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.discover.mockResolvedValue([candidate]);
  mocks.clientQuery.mockResolvedValue({ rows: [] });
  mocks.transaction.mockImplementation((_context: unknown, work: (client: unknown) => unknown) => work({ query: mocks.clientQuery }));
});
it("does not emit a selected warning after the trial was extended beyond its window under lock", async () => {
  mocks.clientQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes("for update") ? [{ status: "TRIAL", trialEndsAt: new Date("2027-01-11T00:00:00Z"), trialWarningSentAt: null }] : [] }));
  expect(await processModuleTrials(now)).toEqual({ warned: 0, expired: 0 });
  expect(mocks.notice).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it.each(["ENABLED", "DISABLED", "SUSPENDED"])("does not expire a trial converted to %s while waiting for its lock", async status => {
  mocks.clientQuery.mockImplementation(async (sql: string) => ({ rows: sql.includes("for update") ? [{ status, trialEndsAt: new Date("2026-12-10T00:00:00Z") }] : [] }));
  expect(await processModuleTrials(now)).toEqual({ warned: 0, expired: 0 });
  expect(mocks.notice).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it("discovers only bounded saved metadata and rechecks that exact tenant/row/non-core module under lock", async () => {
  expect(await processModuleTrials(now)).toEqual({ warned: 0, expired: 0 });
  const [sql, params] = mocks.discover.mock.calls[0];
  expect(sql).toContain('select e.id, e."tenantId", e."moduleKey"');
  expect(sql).toContain('m."isCore" = false');
  expect(sql).toContain('order by e."trialEndsAt", e.id limit 200');
  expect(params).toEqual([now.toISOString(), "2026-12-18T00:00:00.000Z"]);
  expect(mocks.ordinaryQuery).not.toHaveBeenCalled();
  expect(mocks.transaction).toHaveBeenCalledWith({ id: "", tenantId: candidate.tenantId }, expect.any(Function));
  const [lockedSql, lockedParams] = mocks.clientQuery.mock.calls.find(([text]) => text.includes("for update"))!;
  expect(lockedSql).toContain('e."tenantId" = $1 and e."moduleKey" = $2 and e.id = $3');
  expect(lockedSql).toContain('m."isCore" = false');
  expect(lockedParams).toEqual([candidate.tenantId, candidate.moduleKey, candidate.id]);
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
it("does not start tenant writes when trusted discovery fails", async () => {
  mocks.discover.mockRejectedValue(new Error("fixture discovery unavailable"));
  await expect(processModuleTrials(now)).rejects.toThrow("fixture discovery unavailable");
  expect(mocks.transaction).not.toHaveBeenCalled();
});
it("propagates tenant transaction failures without retrying effects on the owner connection", async () => {
  mocks.clientQuery.mockRejectedValue(new Error("fixture transaction aborted"));
  await expect(processModuleTrials(now)).rejects.toThrow("fixture transaction aborted");
  expect(mocks.discover).toHaveBeenCalledTimes(1);
  expect(mocks.ordinaryQuery).not.toHaveBeenCalled();
  expect(mocks.notice).not.toHaveBeenCalled();
  expect(mocks.enqueue).not.toHaveBeenCalled();
});
