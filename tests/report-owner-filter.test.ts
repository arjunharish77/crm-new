import { describe, expect, it } from "vitest";
import { INBUILT_REPORT_OPTIONS } from "@/lib/report-catalog";
import { REPORT_FILTER_SUPPORT, REPORTS_BY_RECORD_OWNER, reportFilterSupport } from "@/lib/report-filter-support";
import { unfilteredNote } from "@/lib/report-widget";
import { usableReportFilters } from "@/lib/server/report-scope";
import { reportPeriod } from "@/lib/server/reports/period";

const role = (fieldPermissions: object) => ({ id: "u1", tenantId: "t1", role: { permissions: { recordAccess: "TEAM", modules: { reports: "read" }, fieldPermissions } } });
const leadOwnerHidden = role({ leads: { ownerId: "hidden" } });
const chosen = { from: "2026-12-01", to: "2026-12-31", ownerIds: ["u2"], teamId: "team1" };

// Reports whose person is whoever did the work, not a record's owner.
const BY_PERSON = [
  "task_sla_performance", "task_productivity", "activity_call_volume_trends", "case_analytics", "internal_tickets", "telephony_call_performance", "admissions_funnel", "partner_performance", "gamification_activity", "targets",
  "counsellor_day_summary", "counsellor_performance", "call_log", "calls_by_hour", "disposition_summary", "disposition_log", "call_disposition_gaps", "callback_follow_up", "missed_calls", "disposition_results", "first_calls",
];

describe("a report's owner filter, for somebody who can't see the owner", () => {
  it("leaves the control out, and keeps the dates", () => {
    expect(reportFilterSupport("sla_response_breaches", leadOwnerHidden)).toEqual({ dates: true, owner: false });
    expect(reportFilterSupport("lead_coverage", leadOwnerHidden)).toMatchObject({ owner: false, more: ["source", "type"] });
    expect(reportFilterSupport("whatsapp_messages", leadOwnerHidden)?.owner).toBe(false);
    expect(reportFilterSupport("sla_response_breaches", role({ leads: { ownerId: "readonly" } }))).toEqual({ dates: true, owner: true });
    expect(reportFilterSupport("sla_response_breaches", null)).toEqual({ dates: true, owner: true });
  });
  it("goes by the records the report is about", () => {
    expect(reportFilterSupport("funnel_conversion_by_stage", leadOwnerHidden)?.owner).toBe(true);
    const oneType = { ...role({}), permissionTemplates: [{ permissions: { fieldPermissions: { "opportunity:type1": { ownerId: "hidden" } } } }] };
    expect(reportFilterSupport("funnel_conversion_by_stage", oneType)?.owner).toBe(false);
    expect(reportFilterSupport("sla_response_breaches", oneType)?.owner).toBe(true);
    for (const key of BY_PERSON) expect(reportFilterSupport(key, role({ leads: { ownerId: "hidden" }, opportunities: { ownerId: "hidden" } }))?.owner, key).toBe(true);
  });
  it("has decided this for every report that takes a person", () => {
    const undecided = INBUILT_REPORT_OPTIONS.map((option) => option.value).filter((key) => REPORT_FILTER_SUPPORT[key]?.owner && !REPORTS_BY_RECORD_OWNER[key] && !BY_PERSON.includes(key));
    expect(undecided).toEqual([]);
  });
  it("ignores a filter sent anyway, and says so", () => {
    const used = usableReportFilters(leadOwnerHidden, "sla_response_breaches", chosen);
    expect(used).toEqual({ from: "2026-12-01", to: "2026-12-31", ownerIds: null, teamId: null, ignored: ["owner", "team"] });
    expect(reportPeriod(used)).toMatchObject({ basis: "SELECTED_DATES", ignoredFilters: ["owner", "team"] });
    expect(usableReportFilters(leadOwnerHidden, "task_sla_performance", chosen)).toBe(chosen);
    expect(usableReportFilters(role({}), "sla_response_breaches", chosen)).toBe(chosen);
  });
  it("says it under a dashboard widget too", () => {
    const widget = { type: "BAR", config: { reportKey: "sla_response_breaches" } };
    expect(unfilteredNote(widget, { dates: true, people: true }, leadOwnerHidden)).toBe("Not filtered by owner or team");
    expect(unfilteredNote(widget, { dates: true, people: true }, role({}))).toBeNull();
  });
});
