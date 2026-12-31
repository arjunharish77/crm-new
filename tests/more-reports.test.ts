import { beforeEach, describe, expect, it, vi } from "vitest";

// The built-in reports on tasks, forms, applications, partners, campaigns, points and payout
// disputes: who may open them, and that what they show is plain, linked correctly and honest when
// there is nothing. The figures themselves are checked against separate SQL in
// scripts/more-reports-smoke.ts.
const db = vi.hoisted(() => {
  const query = vi.fn(async (_sql: string, _values?: unknown[]): Promise<any[]> => []);
  const queryOne = vi.fn(async (_sql: string, _values?: unknown[]): Promise<any> => null);
  const execute = vi.fn(async () => undefined);
  return { query, queryOne, execute, queryAsSystem: query, queryOneAsSystem: queryOne, executeAsSystem: execute };
});
const entitlements = vi.hoisted(() => ({ assertFeatureEnabled: vi.fn(async (..._args: any[]) => undefined), isFeatureEnabledForTenant: vi.fn(async () => true) }));
const modules = vi.hoisted(() => ({ assertTenantModule: vi.fn(async (_user: unknown, _key: string) => undefined) }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/entitlements", async (original) => ({ ...(await original<object>()), ...entitlements }));
vi.mock("@/lib/server/module-entitlements", async (original) => ({ ...(await original<object>()), ...modules }));

import { isMoreReportKey, MORE_REPORT_KEYS, type MoreReportKey } from "@/lib/more-report-keys";
import { MORE_PRESENTATIONS } from "@/lib/more-report-presentation";
import { INBUILT_REPORT_OPTIONS, openInbuiltReports } from "@/lib/report-catalog";
import { REPORT_FILTER_SUPPORT } from "@/lib/report-filter-support";
import { presentReport } from "@/lib/report-presentation";
import { assertReportAccess } from "@/lib/server/reports/access";
import { getMoreReportForTenant } from "@/lib/server/reports/more";
import { formQuestions } from "@/lib/server/reports/more/forms";
import { MORE_REPORT_SAMPLES } from "./fixtures/more-report-samples";

const viewer = (id: string, permissions: Record<string, unknown>, extra = {}): any => ({ id, email: `${id}@example.com`, tenantId: "tenant-1", teamId: "team-1", role: { permissions }, ...extra });
const people = {
  counsellor: viewer("counsellor", { recordAccess: "OWN", modules: { reports: "read", applications: { read: true } } }),
  counsellorWithoutApplications: viewer("counsellor-2", { recordAccess: "OWN", modules: { reports: "read" } }),
  manager: viewer("manager", { recordAccess: "TEAM", modules: { reports: "read", applications: { read: true } } }),
  managerWithoutApplications: viewer("manager-2", { recordAccess: "TEAM", modules: { reports: "read" } }),
  leader: viewer("leader", { recordAccess: "ALL", modules: { reports: "read", applications: { read: true } } }),
  finance: viewer("finance", { recordAccess: "TEAM", modules: { reports: "read", payouts: "read" } }),
  partner: viewer("partner", { recordAccess: "ALL", modules: { reports: "read", payouts: "read", applications: { read: true } }, isPartnerRole: true }, { isPartner: true }),
  admin: viewer("admin", {}, { isTenantAdmin: true }),
};
const allowed = (user: any) => MORE_REPORT_KEYS.filter((key) => { try { assertReportAccess(user, key); return true; } catch { return false; } });

beforeEach(() => {
  vi.clearAllMocks();
  modules.assertTenantModule.mockResolvedValue(undefined);
});

describe("who may open them", () => {
  it("follows the audience of each report", () => {
    expect(allowed(people.counsellor)).toEqual(["task_productivity", "admissions_funnel", "close_reasons", "targets"]);
    expect(allowed(people.counsellorWithoutApplications)).toEqual(["task_productivity", "close_reasons", "targets"]);
    expect(allowed(people.manager)).toEqual(["task_productivity", "form_results", "admissions_funnel", "close_reasons", "first_calls", "campaign_influence", "gamification_activity", "targets"]);
    expect(allowed(people.managerWithoutApplications)).not.toContain("admissions_funnel");
    expect(allowed(people.leader)).toContain("partner_performance");
    expect(allowed(people.leader)).not.toContain("payout_disputes");
    expect(allowed(people.finance)).toContain("payout_disputes");
    expect(allowed(people.finance)).not.toContain("partner_performance");
    expect(allowed(people.admin)).toEqual(MORE_REPORT_KEYS);
  });

  it("refuses partner logins everything", () => expect(allowed(people.partner)).toEqual([]));

  it.each(MORE_REPORT_KEYS.filter((key) => !["task_productivity", "admissions_funnel", "close_reasons", "targets"].includes(key)))("%s is refused before anything is read", async (key) => {
    await expect(getMoreReportForTenant(people.counsellor, key)).rejects.toThrow("REPORT_ACCESS_DENIED");
    expect(db.query).not.toHaveBeenCalled();
  });

  // Targets and lead sources belong to no module.
  it.each(MORE_REPORT_KEYS.filter((key) => key !== "targets" && key !== "lead_sources"))("%s is refused when its module is off", async (key) => {
    modules.assertTenantModule.mockRejectedValue(new Error("MODULE_DISABLED"));
    await expect(getMoreReportForTenant(people.admin, key)).rejects.toThrow("MODULE_DISABLED");
    expect(db.query).not.toHaveBeenCalled();
  });

  it("is listed in the library for the same people, with its dates and people filters", () => {
    for (const user of Object.values(people)) expect(openInbuiltReports(user).map((option) => option.value).filter(isMoreReportKey).sort()).toEqual([...allowed(user)].sort());
    for (const key of MORE_REPORT_KEYS) {
      expect(INBUILT_REPORT_OPTIONS.filter((option) => option.value === key).map((option) => option.endpoint)).toEqual([`/reports/inbuilt/more/${key}`]);
      expect(REPORT_FILTER_SUPPORT[key]).toEqual({ dates: true, owner: key !== "payout_disputes" && key !== "lead_sources" });
      expect(presentReport(key, MORE_REPORT_SAMPLES[key]).method).toBe(show(key).method);
    }
  });

  it("knows its own keys only", () => {
    expect(isMoreReportKey("payout_disputes")).toBe(true);
    expect(isMoreReportKey("toString")).toBe(false);
  });
});

// Review 24 Dec 2026: the list of the largest opportunities showed their titles to a role that hides them.
describe("opportunity titles in Opportunities reached by campaigns", () => {
  const read = async (user: any) => {
    db.query.mockClear();
    db.query.mockImplementation(async (sql: string) => (String(sql).includes('from "OpportunityType"') ? [{ id: "type-1" }, { id: "type-2" }] : []));
    await getMoreReportForTenant(user, "campaign_influence");
    db.query.mockImplementation(async () => []);
    const calls = db.query.mock.calls.filter(([sql]) => String(sql).includes("with deals as materialized"));
    expect(calls).toHaveLength(3);
    return calls.map(([sql, values]) => ({ sql: String(sql), values: values as unknown[] }));
  };
  const titleOf = (sql: string) => sql.match(/select deal\.id, ([\s\S]+?) as title,/)![1];

  it("are replaced for the opportunity types whose title the role hides, and for opportunities without a type when every type is covered", async () => {
    const everyType = viewer("manager-3", { recordAccess: "TEAM", modules: { reports: "read" }, fieldPermissions: { opportunities: { title: "hidden" } } });
    for (const { sql, values } of await read(everyType)) {
      expect(titleOf(sql)).toMatch(/^case when deal\."opportunityTypeId" = any\(\$\d+::text\[\]\) or deal\."opportunityTypeId" is null then \$\d+::text else deal\.title end$/);
      expect(values).toContainEqual(["type-1", "type-2"]);
      expect(values).toContain("[name hidden]");
    }
    const oneType = { ...people.manager, permissionTemplates: [{ permissions: { fieldPermissions: { "opportunity:type-2": { title: "hidden" } } } }] };
    for (const { sql, values } of await read(oneType)) {
      expect(titleOf(sql)).toMatch(/^case when deal\."opportunityTypeId" = any\(\$\d+::text\[\]\) then \$\d+::text else deal\.title end$/);
      expect(values).toContainEqual(["type-2"]);
    }
  });

  it("stay as they are for a role that may see them", async () => {
    for (const { sql, values } of await read(people.manager)) {
      expect(titleOf(sql)).toBe("deal.title");
      expect(values).not.toContain("[name hidden]");
    }
  });
});

describe("Why opportunities are won or lost", () => {
  it("leaves out the opportunity types whose stage or closing date the role hides, and the owners when it hides those", async () => {
    const read = async (user: any) => {
      db.query.mockClear();
      db.query.mockImplementation(async (sql: string) => (String(sql).includes('from "OpportunityType"') ? [{ id: "type-1" }, { id: "type-2" }] : String(sql).includes("grouping(") ? [{ all: 1, won: 1, lost: 0 }, { all: 0, ownerId: "u9", won: 1, lost: 0 }] : []));
      const report = await getMoreReportForTenant(user, "close_reasons");
      db.query.mockImplementation(async () => []);
      const calls = db.query.mock.calls.filter(([sql]) => String(sql).includes("with closed as materialized"));
      expect(calls).toHaveLength(4);
      return { report, calls: calls.map(([sql, values]) => ({ sql: String(sql), values: values as unknown[] })) };
    };
    const open = await read(people.counsellor);
    expect(open.report.people).toHaveLength(1);
    for (const { sql } of open.calls) expect(sql).not.toMatch(/not \(deal\."opportunityTypeId" = any/);

    const everyType = { ...people.counsellor, role: { permissions: { ...people.counsellor.role.permissions, fieldPermissions: { opportunities: { stageId: "hidden", ownerId: "hidden" } } } } };
    const closed = await read(everyType);
    expect(closed.report.people).toEqual([]);
    for (const { sql, values } of closed.calls) {
      expect(sql).toMatch(/not \(deal\."opportunityTypeId" = any\(\$\d+::text\[\]\)\)\) and deal\."opportunityTypeId" is not null/);
      expect(values).toContainEqual(["type-1", "type-2"]);
    }
    const oneType = { ...people.counsellor, permissionTemplates: [{ permissions: { fieldPermissions: { "opportunity:type-2": { closedAt: "hidden" } } } }] };
    for (const { values } of (await read(oneType)).calls) expect(values).toContainEqual(["type-2"]);
  });
});

describe("questions on a form", () => {
  it("uses the name answers are saved under, skips hidden ones and marks those asked of some people", () => {
    expect(formQuestions({
      tabs: [{ id: "t1" }, { id: "t2", logic: { fieldId: "a" } }],
      sections: [{ id: "s1", tabId: "t2" }],
      fields: [
        { id: "a", label: "City", required: true },
        { id: "b", label: "Phone number", mapping: "phone" },
        { id: "c", label: "utm", type: "hidden" },
        { id: "d", label: "City" },
        { id: "e", label: "Budget", sectionId: "s1" },
      ],
    })).toEqual([
      { key: "City", question: "City", required: true, conditional: false },
      { key: "phone", question: "Phone number", required: false, conditional: false },
      { key: "Budget", question: "Budget", required: false, conditional: true },
    ]);
    expect(formQuestions(null)).toEqual([]);
  });
});

const context = (extra = {}): any => ({ from: "2026-12-01", to: "2026-12-22", ownerId: null, teamId: null, ...extra });
const show = (key: MoreReportKey, report = MORE_REPORT_SAMPLES[key], extra = {}): any => MORE_PRESENTATIONS[key](report, context(extra));
const tableOf = (parts: any, key: string) => parts.tables.find((item: any) => item?.key === key);

describe("what they show", () => {
  it.each(MORE_REPORT_KEYS)("%s explains itself and says when it is empty", (key) => {
    expect(show(key).empty).toBe(false);
    expect(show(key).method).toBeTruthy();
    expect(show(key).figures.length).toBeGreaterThan(2);
    expect(show(key, {}).empty).toBe(true);
    // A missing figure is a dash or nought, never a broken number.
    expect(JSON.stringify(show(key, {}))).not.toMatch(/NaN|undefined|Infinity|\[object/);
  });

  it.each(MORE_REPORT_KEYS)("%s puts no ids in its columns or words", (key) => {
    const parts = show(key);
    const columns = parts.tables.flatMap((item: any) => (item?.columns ?? []).map((column: any) => column.key));
    expect(columns.filter((name: string) => /Id$/.test(name))).toEqual([]);
    const words = JSON.stringify([parts.figures.map((item: any) => [item.label, item.hint]), parts.method, parts.notes, parts.definitions]);
    expect(words).not.toMatch(/tenant|(user|task|form|app|opp|camp)-\d|\d{4}-\d\d-\d\dT/i);
  });

  it("links the task figures only when the task list can show the same people", () => {
    const hrefs = (extra: object) => show("task_productivity", undefined, extra).figures.map((item: any) => item.href).filter(Boolean);
    expect(hrefs({})).toEqual(["/dashboard/tasks?owner=all&view=open", "/dashboard/tasks?owner=all&view=overdue"]);
    expect(hrefs({ ownerId: "user-1" })[0]).toContain("owner=user-1");
    expect(hrefs({ ownerId: "user-1,user-2" })).toEqual([]);
    expect(hrefs({ teamId: "team-1" })).toEqual([]);
  });

  it("says when a list is cut short", () => {
    expect(show("task_productivity").notes).toContain("The list shows 1 of 60 overdue tasks.");
    expect(show("campaign_influence").notes).toContain("The list shows 1 of 70 opportunities.");
  });

  it("names the reasons, and says how many have none", () => {
    const parts = show("close_reasons");
    expect(tableOf(parts, "lost").rows.map((row: any) => row.cells.reason)).toEqual(["Fees too high", "No reason chosen"]);
    expect(parts.figures.find((item: any) => item.label === "Most common reason lost")).toMatchObject({ value: "Fees too high", hint: "60 opportunities" });
    expect(parts.notes).toEqual([expect.stringMatching(/^10 opportunities have no reason/), "The list shows 1 of 70 opportunities."]);
    // Somebody who may not see who owns an opportunity gets no people and no owner column.
    const { people: _people, records, ...rest } = MORE_REPORT_SAMPLES.close_reasons;
    const closed = show("close_reasons", { ...rest, people: [], records: records.map(({ person: _person, personId: _id, team: _team, ...row }: any) => row) });
    expect(tableOf(closed, "people")).toBeUndefined();
    expect(tableOf(closed, "records").columns.map((column: any) => column.key)).not.toContain("person");
  });

  it("says what isn't recorded instead of guessing", () => {
    expect(tableOf(show("form_results"), "devices")!.rows.map((row: any) => row.cells.device)).toEqual(["Phone", "Not known"]);
    expect(tableOf(show("form_results"), "pages")!.rows.map((row: any) => row.cells.page)).toEqual(["example.com/mba", "Not known"]);
    expect(tableOf(show("form_results"), "sources")).toBeUndefined();
    expect(show("campaign_influence").notes.join(" ")).toMatch(/up to 90 days before the opportunity was created/);
    expect(show("admissions_funnel").notes.join(" ")).toMatch(/Offers, fees and decisions aren't recorded/);
    expect(show("partner_performance").notes.join(" ")).toMatch(/doesn't record which partner first brought a lead/);
    expect(show("payout_disputes").notes.join(" ")).toMatch(/can't be grouped by reason/);
  });

  it("works out what a lead, an opportunity and an enrolment cost from the sources that have costs", () => {
    const shown = show("lead_sources"), figureOf = (label: string) => shown.figures.find((item: any) => item.label === label);
    // 100 for the 5 new leads of the source with costs; the agency's 3 free ones don't make it cheaper.
    expect(tableOf(shown, "sources").rows[0].cells).toMatchObject({ perLead: 20, perWon: 100 });
    expect(tableOf(shown, "sources").rows[1].cells.perLead).toBeUndefined();
    expect(tableOf(shown, "sources").totals).toMatchObject({ newLeads: 8, opportunities: 4, perLead: 20, perWon: 100 });
    expect(figureOf("Cost per new lead")).toMatchObject({ hint: "Of the sources that have costs" });
    expect(tableOf(shown, "sources").rows[0].href).toBe("/dashboard/settings/integrations/lead-sources/source-1");
    const { sources, totals, ...rest } = MORE_REPORT_SAMPLES.lead_sources;
    const free = show("lead_sources", { ...rest, campaigns: [], totals: { ...totals, spend: null }, sources: sources.map((row: any) => ({ ...row, sourceId: undefined, spend: null })) });
    expect(tableOf(free, "sources").columns.map((column: any) => column.key)).not.toContain("spend");
    expect(tableOf(free, "sources").rows[0].href).toBeUndefined();
    expect(free.notes.join(" ")).toMatch(/No costs yet/);
  });

  it("shows how soon leads are called, on which call they are reached and which booked calls took place", () => {
    const shown = show("first_calls"), figureOf = (label: string) => shown.figures.find((item: any) => item.label === label);
    expect(figureOf("First calls")).toMatchObject({ hint: "2 not finished yet", href: "/dashboard/call-center/new-leads" });
    expect([figureOf("Called within 5 minutes").hint, figureOf("Reached").hint, figureOf("Booked calls kept").hint]).toEqual(["6 of 10", "5 of 10", "2 kept, 1 missed"]);
    expect(tableOf(shown, "tries").rows.map((row: any) => row.cells.call)).toEqual(["1st call", "3rd call"]);
    expect(tableOf(shown, "ends").rows[0].cells).toMatchObject({ reason: "Spoke to them", share: 5 / 8 });
    expect(tableOf(shown, "starts").rows[0].cells.start).toBe("A new one comes in");
    expect(shown.notes.join(" ")).toMatch(/2 first calls are not finished.*1 booked call is over without a result/);
    const quiet = show("first_calls", { totals: { came: 0, called: 0, quick: 0, reached: 0, open: 0 } });
    expect([quiet.empty, quiet.figures.length, tableOf(quiet, "bookings")]).toEqual([true, 5, undefined]);
  });

  it("leaves commission out for people without payouts access", () => {
    const columns = (report: any) => tableOf(show("partner_performance", report), "partners").columns.map((column: any) => column.key);
    expect(columns(MORE_REPORT_SAMPLES.partner_performance)).not.toContain("commission");
    expect(columns({ ...MORE_REPORT_SAMPLES.partner_performance, money: true })).toEqual(expect.arrayContaining(["commission", "paid", "toPay"]));
  });

  it("says which working hours a partner's first response was measured in", () => {
    const note = (firstResponse: object) => show("partner_performance", { ...MORE_REPORT_SAMPLES.partner_performance, firstResponseMinutes: 90, firstResponse }).notes.join(" ");
    expect(note({ basis: "WORKING_HOURS", workspaceHours: true })).toMatch(/workspace's hours for reports/);
    expect(note({ basis: "WORKING_HOURS", workspaceHours: false })).not.toMatch(/workspace's hours/);
    expect(note({ basis: "CLOCK_HOURS", workspaceHours: false })).toMatch(/clock hours, day and night/);
  });

  it("offers the payouts page to admins only", () => {
    const hrefs = (admin: boolean) => show("payout_disputes", { ...MORE_REPORT_SAMPLES.payout_disputes, admin }).figures.map((item: any) => item.href).filter(Boolean);
    expect(hrefs(true)).toEqual(["/dashboard/payouts?tab=disputes"]);
    expect(hrefs(false)).toEqual([]);
  });
});

describe("a report whose module is switched off for the workspace (27 Dec 2026)", () => {
  const manager = { id: "m", hasReports: true, role: { permissions: { recordAccess: "ALL" } } };
  it("is refused when asked for directly, as the catalogue already hides it", () => {
    expect(() => assertReportAccess(manager as any, "task_productivity")).not.toThrow();
    expect(() => assertReportAccess({ ...manager, moduleEntitlements: { TASKS: "DISABLED" } } as any, "task_productivity")).toThrow(expect.objectContaining({ userMessage: "This report is switched off in this workspace." }));
    expect(() => assertReportAccess({ ...manager, isPlatformAdmin: true, moduleEntitlements: { TASKS: "DISABLED" } } as any, "task_productivity")).not.toThrow();
  });
});
