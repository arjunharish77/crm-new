import { describe, expect, it } from "vitest";
import { canSeeReport, reportAudience } from "@/lib/report-access";

const role = (recordAccess: string | undefined, modules: Record<string, unknown> = {}, extra = {}) => ({ role: { permissions: { recordAccess, modules: { admin: "none", reports: "read", ...modules }, ...extra } } });
const counsellor = role("OWN", { payouts: "none" });
const manager = role("TEAM");
const head = role("ALL", { payouts: "read" });

describe("who sees which report (Q4)", () => {
  it("gives a counsellor the everyday reports only", () => {
    for (const key of ["funnel_conversion_by_stage", "activity_call_volume_trends", "telephony_call_performance", "rep_performance", "sla_response_breaches", "task_sla_performance", "case_analytics"]) expect(canSeeReport(counsellor, key), key).toBe(true);
    for (const key of ["period_comparison", "distribution_fairness", "forecast", "commission_payout_summary", "campaign_roi", "executive_scorecard"]) expect(canSeeReport(counsellor, key), key).toBe(false);
  });
  it("gives managers team reports but not money or leadership reports", () => {
    for (const key of ["funnel_conversion_by_source_campaign", "period_comparison", "distribution_fairness", "data_quality", "forecast"]) expect(canSeeReport(manager, key), key).toBe(true);
    for (const key of ["commission_payout_summary", "campaign_roi", "lead_source_roi", "executive_scorecard"]) expect(canSeeReport(manager, key), key).toBe(false);
  });
  it("needs Payouts access that was granted, not just unset", () => {
    expect(canSeeReport(head, "commission_payout_summary")).toBe(true);
    expect(canSeeReport(role("ALL"), "commission_payout_summary")).toBe(false);
    expect(canSeeReport(role("OWN", { payouts: "read" }), "commission_payout_summary")).toBe(true);
  });
  it("gives everyone the internal tickets report, except a role without Internal Tickets", () => {
    expect(canSeeReport(role("OWN", { internalTickets: "read" }), "internal_tickets")).toBe(true);
    expect(canSeeReport(role("ALL", { internalTickets: "none" }), "internal_tickets")).toBe(false);
    expect(canSeeReport(role("ALL", { reports: "none", internalTickets: "full" }), "internal_tickets")).toBe(false);
  });
  it("shows leadership reports to roles that see all records", () => {
    expect(canSeeReport(head, "executive_scorecard")).toBe(true);
    expect(canSeeReport(role(undefined), "executive_scorecard")).toBe(false);
  });
  it("opens everything to admins and nothing to partners, no-report roles or nobody", () => {
    expect(canSeeReport({ isTenantAdmin: true }, "executive_scorecard")).toBe(true);
    expect(canSeeReport({ role: { permissions: { modules: { admin: "full" }, recordAccess: "ALL" } } }, "commission_payout_summary")).toBe(true);
    expect(canSeeReport(role("OWN", { payouts: "read" }, { isPartnerRole: true }), "rep_performance")).toBe(false);
    expect(canSeeReport(role("ALL", { reports: "none" }), "rep_performance")).toBe(false);
    expect(canSeeReport(null, "rep_performance")).toBe(false);
  });
  it("treats an unlisted report as managers only", () => expect(reportAudience("brand_new_report")).toBe("MANAGER"));
});
