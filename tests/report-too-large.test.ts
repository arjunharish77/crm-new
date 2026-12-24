import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.fn();
vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: vi.fn(async () => null), execute: vi.fn(), queryAsSystem: queryMock, queryOneAsSystem: vi.fn(async () => null), executeAsSystem: vi.fn() }));
vi.mock("@/lib/server/reports/activity-kinds", () => ({ loadActivityTypes: async () => new Map([["call", { name: "Phone Call", kind: "CALL" }]]) }));
vi.mock("@/lib/server/date-format", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/server/date-format")>()),
  getTenantTimeZone: vi.fn(async () => "Asia/Kolkata"),
}));

const admin = { id: "admin-1", tenantId: "tenant-1", isTenantAdmin: true };

describe("reports over a very large workspace", () => {
  beforeEach(() => queryMock.mockReset());

  it("reads one record past the limit and refuses the report when it is there", async () => {
    const { reportRows } = await import("@/lib/server/report-scope");
    const { REPORT_ROW_LIMIT, ReportTooLargeError } = await import("@/lib/server/report-too-large");
    queryMock.mockResolvedValueOnce(new Array(REPORT_ROW_LIMIT).fill({ id: "a" }));
    expect(await reportRows("select 1", [])).toHaveLength(REPORT_ROW_LIMIT);
    expect(queryMock.mock.calls[0][0]).toContain(`limit ${REPORT_ROW_LIMIT + 1}`);
    queryMock.mockResolvedValueOnce(new Array(REPORT_ROW_LIMIT + 1).fill({ id: "a" }));
    await expect(reportRows("select 1", [])).rejects.toBeInstanceOf(ReportTooLargeError);
  });

  // Review 24 Dec 2026: Call results and the executive scorecard read every call with no limit.
  it("refuses Call results over more calls than a report may hold, instead of reading them all", async () => {
    const { loadCallRows } = await import("@/lib/server/reports/calls/shared");
    const { REPORT_ROW_LIMIT, ReportTooLargeError } = await import("@/lib/server/report-too-large");
    const calls = (count: number) => queryMock.mockImplementation(async (sql: string) => (String(sql).includes("from calls f") ? new Array(count).fill({ id: "c", status: "completed", duration: 30 }) : String(sql).includes("from bot_calls") ? [{ count: 2 }] : []));
    calls(REPORT_ROW_LIMIT);
    expect(await loadCallRows(admin)).toMatchObject({ botCalls: 2 });
    const read = queryMock.mock.calls.find(([sql]) => String(sql).includes("from calls f"))!;
    expect(String(read[0])).toContain(`limit ${REPORT_ROW_LIMIT + 1}`);
    calls(REPORT_ROW_LIMIT + 1);
    await expect(loadCallRows(admin)).rejects.toBeInstanceOf(ReportTooLargeError);
  });

  it("answers with a message people can act on instead of a server error", async () => {
    const { serverError } = await import("@/lib/server/http");
    const { ReportTooLargeError } = await import("@/lib/server/report-too-large");
    const response = serverError("Unable to load report", new ReportTooLargeError());
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain("Choose a shorter period, a person or a team.");
  });

  // Review 24 Dec 2026 (WhatsApp): a chat's daily timeline line is created in the lead owner's name,
  // also for incoming and automatic messages, and counted as the owner's activity.
  it("counts no WhatsApp chat line as anyone's activity, in Rep performance, first-response breaches and Activity trends", async () => {
    const { loadReportActivities } = await import("@/lib/server/reports/activities");
    queryMock.mockResolvedValue([]);
    for (const options of [{}, { byDay: true }]) {
      await loadReportActivities(admin, undefined, options);
      const [sql, values] = queryMock.mock.calls.at(-1)! as [string, unknown[]];
      const tenant = sql.match(/where id not in \(select message\."activityId" from "WhatsAppMessage" message where message\."tenantId" = \$(\d+) and message\."activityId" is not null\)/)!;
      expect(values[Number(tenant[1]) - 1]).toBe("tenant-1");
      // Left out before the rows are counted, for every person and day.
      expect(sql.indexOf("where id not in")).toBeLessThan(sql.indexOf("group by"));
      expect(sql).toMatch(/select id, "typeId", "createdBy"/);
    }
  });

  it("lets the database count activities, by day only when asked", async () => {
    const { loadReportActivities } = await import("@/lib/server/reports/activities");
    queryMock.mockResolvedValue([{ typeId: "call", createdBy: "u1", createdAt: "2026-12-01T05:00:00Z", completedAt: null, dueAt: null, slaStatus: null, slaTarget: null, count: 40 }]);
    expect(await loadReportActivities(admin)).toMatchObject([{ kind: "CALL", typeName: "Phone Call", count: 40 }]);
    expect(queryMock.mock.calls.at(-1)![0]).toContain("count(*)::int as count");
    expect(queryMock.mock.calls.at(-1)![0]).not.toContain("date_trunc");
    await loadReportActivities(admin, undefined, { byDay: true });
    expect(queryMock.mock.calls.at(-1)![0]).toContain("date_trunc");
    expect(queryMock.mock.calls.at(-1)![1]).toContain("Asia/Kolkata");
  });
});
