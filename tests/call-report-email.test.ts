import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn(), user: vi.fn(), queue: vi.fn(), report: vi.fn() }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<typeof import("@/lib/db/query")>()), query: mocks.query }));
vi.mock("@/lib/repositories/auth-admin-postgres", () => ({ getCurrentUserById: mocks.user }));
vi.mock("@/lib/server/communications", () => ({ queueCommunicationForTenant: mocks.queue }));
vi.mock("@/lib/server/reports/calls", () => ({ getCallReportForTenant: mocks.report, NO_CALL_FILTERS: { from: null, to: null } }));

import { assertScheduleRecipients, ReportScheduleError, sendDaySummaries } from "@/lib/server/reports/calls/email";

const person = (id: string, permissions: object = {}, extra: object = {}) => ({ id, tenantId: "t", email: `${id}@crm.test`, role: { permissions: { recordAccess: "OWN", modules: { reports: { read: true } }, ...permissions } }, ...extra }) as any;
const people: Record<string, any> = { lead: person("lead", {}, { hasReports: true }), second: person("second", {}, { hasReports: true }), rep: person("rep"), partner: person("partner", { isPartnerRole: true }) };
const refusal = (owner: any, schedule: any) => assertScheduleRecipients(owner, schedule).then(() => null, (error) => (error instanceof ReportScheduleError ? error.userMessage : error));

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.query.mockImplementation(async (_sql: string, [, email]: string[]) => (people[email.split("@")[0]] ? [{ id: email.split("@")[0] }] : []));
  mocks.user.mockImplementation(async (id: string) => people[id]);
  mocks.report.mockImplementation(async (user: any) => ({ filters: {}, totals: { calls: user.id === "lead" ? 11 : 22, dispositions: 3 }, people: [{ person: `Only for ${user.id}`, personId: "x", calls: 1, connected: 1, dispositions: 2, missed: 0 }], teams: [], days: [] }));
});

describe("who a report may be emailed to", () => {
  const day = { reportKey: "counsellor_day_summary", format: "LINK" };
  it("a file only to the person who set it up; a link to anyone", async () => {
    const file = { reportKey: "call_log", format: "XLSX" };
    expect(await refusal(people.lead, { ...file, recipients: ["lead@crm.test", "second@crm.test"] })).toContain("Send a link instead");
    expect(await refusal(people.lead, { ...file, recipients: ["LEAD@crm.test"] })).toBeNull();
    expect(await refusal(people.lead, { reportKey: "call_log", format: "LINK", recipients: ["second@crm.test"] })).toBeNull();
    for (const reportKey of ["rep_performance", "email_engagement", "custom:r1"]) {
      expect(await refusal(people.lead, { reportKey, format: "XLSX", recipients: ["lead@crm.test", "second@crm.test"] })).toContain("Send a link instead");
      expect(await refusal(people.lead, { reportKey, format: "CSV", recipients: ["lead@crm.test"] })).toBeNull();
      expect(await refusal(people.lead, { reportKey, format: "LINK", recipients: ["second@crm.test"] })).toBeNull();
    }
  });
  it("the daily summary from a manager, to people who may open the report", async () => {
    expect(await refusal(people.lead, { ...day, recipients: ["lead@crm.test", "second@crm.test"] })).toBeNull();
    expect(await refusal(people.rep, { ...day, recipients: ["rep@crm.test"] })).toContain("Only a manager or an admin");
    expect(await refusal(people.lead, { ...day, recipients: ["lead@crm.test", "partner@crm.test", "stranger@crm.test"] })).toContain("Remove partner@crm.test, stranger@crm.test.");
  });
});

describe("the daily summary", () => {
  const options = { subject: "Daily", dates: " for 22 Dec 2026", link: "https://crm.test/r", period: { from: "2026-12-22", to: "2026-12-22" } };
  it("is worked out for each recipient with their own access", async () => {
    const failed = await sendDaySummaries({ id: "s", tenantId: "t", userId: "lead", recipients: ["lead@crm.test", "second@crm.test", "partner@crm.test"] }, options);
    expect(failed).toEqual(["partner@crm.test"]);
    expect(mocks.report.mock.calls.map(([user, key, filters]) => [user.id, key, filters.from, filters.to])).toEqual([["lead", "counsellor_day_summary", "2026-12-22", "2026-12-22"], ["second", "counsellor_day_summary", "2026-12-22", "2026-12-22"]]);
    const bodies = Object.fromEntries(mocks.queue.mock.calls.map(([, message]) => [message.recipient, message.body as string]));
    expect(bodies["lead@crm.test"]).toContain("Calls: 11");
    expect(bodies["lead@crm.test"]).toContain("Only for lead: 1 call, 1 connected, 2 dispositions, 0 follow-ups overdue");
    expect(bodies["lead@crm.test"]).not.toContain("Only for second");
    expect(bodies["second@crm.test"]).toContain("Calls: 22");
  });
  it("one failure doesn't stop the others", async () => {
    mocks.queue.mockRejectedValueOnce(new Error("down"));
    expect(await sendDaySummaries({ id: "s", tenantId: "t", userId: "lead", recipients: ["lead@crm.test", "second@crm.test"] }, options)).toEqual(["lead@crm.test"]);
    expect(mocks.queue).toHaveBeenCalledTimes(2);
  });
});
