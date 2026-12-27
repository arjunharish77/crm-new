import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), useParams: () => ({}), usePathname: () => "/dashboard/communications/campaigns" }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
vi.mock("@/hooks/use-lead-status-options", () => ({ useLeadStatusOptions: () => [] }));
vi.mock("@/components/common/dialogs-provider", () => ({ useConfirm: () => vi.fn(async () => true), useAskText: () => vi.fn(async () => null) }));

import * as ab from "@/lib/communication-campaigns/ab-test";
import { EXCLUSION_REASONS } from "@/lib/communication-audiences/definition";
import { LATE_SEND_MAX_MINUTES, MISSED_RUN_GRACE_MINUTES } from "@/lib/communication-campaigns/schedule";
import { updateCampaignSchema } from "@/lib/communication-campaigns/schemas";
import { draftValidationErrors } from "@/lib/server/communication-campaigns";
import { CAVEATS, ATTRIBUTION_MODEL } from "@/lib/communication-analytics/metrics";
import * as ui from "@/components/communications/campaigns/types";
import { CampaignCalendar, CampaignStatusBadge } from "@/components/communications/campaigns/campaign-list";
import { campaignActionsFor, campaignTimeline } from "@/components/communications/campaigns/campaign-actions";
import { RunCard, RunMonitor, runProgress } from "@/components/communications/campaigns/run-monitor";
import { AbResults } from "@/components/communications/campaigns/ab-results";
import { ResendSummary } from "@/components/communications/campaigns/resend-dialog";
import { EstimateSummary } from "@/components/communications/campaigns/estimate-panel";
import { AudiencePreviewSummary, astToFilterConfig, filterConfigToAst } from "@/components/communications/campaigns/audience-picker";
import { DatasetTable, formatDatasetCell, type DatasetResultView } from "@/components/communications/campaigns/analytics-dataset";
import { scheduleDraftFrom, schedulePayload } from "@/components/communications/campaigns/schedule-editor";
import { CampaignComposer, composerClientErrors, composerDraftFrom, composerPayload, fieldForInputPath } from "@/components/communications/campaigns/campaign-composer";
import { PolicyList, conditionsText, levelsText, policyPayload, type PolicyView } from "@/components/communications/approvals/approval-policies";
import { rejectReasonRequest, reviewHrefFor } from "@/lib/approval-inbox-ui";

// P3 WP-3O: the campaign screens. The browser copies of server constants stay in step; stable API codes
// map to the composer field that fixes them; the run monitor shows every count incl. Do not Email skips
// and held reasons; A/B results always carry the caveats; the resend dialog shows its caveat; analytics
// keep "attributed, not caused" and "opens are estimates"; the approval rules UI and the inbox reject
// dialog (a reason is required for engine campaigns); accessible markup (labels, roles, live regions).

const render = (element: ReturnType<typeof createElement>) => renderToStaticMarkup(element);

const campaign = (over: Partial<ui.CampaignView> = {}): ui.CampaignView => ({
  id: "c1", name: "Open day", description: null, status: "DRAFT", lockVersion: 1, subject: "Visit us", body: "", templateId: null, senderIdentityId: null,
  audience: { type: "LEAD_LIST", leadListId: "l1" }, audiencePolicy: "SNAPSHOT", maxRecipients: null, budgetCredits: null, scheduledAt: null, scheduleTimezone: "Asia/Kolkata",
  recurrence: null, missedRunPolicy: null, quietHours: { enabled: true, start: "21:00", end: "09:00" }, trackingMode: "ON", utmDefaults: {}, currentVersionId: null,
  approvedVersionId: null, approvalBasis: null, approvedBy: null, approvedAt: null, submittedBy: null, submittedAt: null, statusReason: null, nextOccurrenceAt: null,
  purposeKey: null, abTest: null, createdBy: "u1", createdAt: "2026-12-14T04:00:00Z", updatedAt: "2026-12-14T05:00:00Z", rights: { manage: true, approve: true }, ...over,
});

describe("browser copies of server constants", () => {
  it("A/B limits, schedule limits and exclusion reasons match the server modules", () => {
    expect(ui.AB_VARIANT_KEYS).toEqual(ab.AB_VARIANT_KEYS);
    expect([ui.AB_TEST_PERCENT_MIN, ui.AB_TEST_PERCENT_MAX, ui.AB_SPLIT_ALL_PERCENT, ui.AB_WINDOW_HOURS_MIN, ui.AB_WINDOW_HOURS_MAX])
      .toEqual([ab.AB_TEST_PERCENT_MIN, ab.AB_TEST_PERCENT_MAX, ab.AB_SPLIT_ALL_PERCENT, ab.AB_WINDOW_HOURS_MIN, ab.AB_WINDOW_HOURS_MAX]);
    expect([ui.LATE_SEND_MAX_MINUTES, ui.MISSED_RUN_GRACE_MINUTES]).toEqual([LATE_SEND_MAX_MINUTES, MISSED_RUN_GRACE_MINUTES]);
    expect(Object.keys(ui.EXCLUSION_REASON_TEXT).sort()).toEqual([...EXCLUSION_REASONS].sort());
  });

  it("every A/B draft error and submit validation code has words and a field", () => {
    const codes = ["AB_VARIANT_COUNT", "AB_VARIANT_KEYS_NOT_SEQUENTIAL", "AB_VARIANTS_IDENTICAL", "AB_TEST_PERCENT_INVALID", "AB_METRIC_INVALID", "AB_METRIC_NEEDS_TRACKING", "AB_WINDOW_INVALID", "AB_RULE_METRIC_UNAVAILABLE", "AB_REMAINDER_NOT_RECURRING", "AB_SEED_MISSING",
      "NAME_REQUIRED", "SUBJECT_REQUIRED", "CONTENT_REQUIRED", "AUDIENCE_REQUIRED", "MAX_RECIPIENTS_REQUIRED_FOR_DYNAMIC", "SCHEDULE_IN_PAST", "RECURRENCE_INVALID", "RECURRENCE_NO_FUTURE_OCCURRENCE",
      "TEMPLATE_NOT_FOUND", "SENDER_NOT_FOUND", "AUDIENCE_LIST_NOT_FOUND", "AUDIENCE_VIEW_NOT_FOUND", "AUDIENCE_VIEW_NOT_OPEN", "AUDIENCE_LIST_NOT_OPEN", "TEMPLATE_NOT_APPROVED", "FIELD_NOT_PERMITTED"];
    for (const code of codes) expect(ui.VALIDATION_TEXT[code], code).toMatchObject({ field: expect.stringMatching(/^campaign-/), message: expect.any(String) });
  });

  it("the run monitor lists Do not Email skips", () => {
    expect(ui.RUN_COUNT_LABELS.find((item) => item.key === "skippedDoNotEmail")?.label).toBe("Skipped: Do not Email");
  });
});

describe("API problems → fields", () => {
  it("422 VALIDATION_FAILED lists each code at its field; unknown codes are kept, not hidden", () => {
    const problem = ui.apiProblem({ message: "The campaign isn't ready to submit.", body: { errorCode: "VALIDATION_FAILED", errors: ["SUBJECT_REQUIRED", "AB_WINDOW_INVALID", "SOMETHING_NEW"] } });
    expect(problem.code).toBe("VALIDATION_FAILED");
    expect(problem.errors.map((item) => [item.code, item.field])).toEqual([["SUBJECT_REQUIRED", "campaign-subject"], ["AB_WINDOW_INVALID", "campaign-ab"], ["SOMETHING_NEW", null]]);
    expect(problem.errors[2].message).toContain("SOMETHING_NEW");
  });
  it("launch refusals use run reason words; earliestAt and field lists are read", () => {
    const launch = ui.apiProblem({ message: "x", body: { errorCode: "VALIDATION_FAILED", errors: ["PRICE_NOT_CONFIGURED"] } });
    expect(launch.errors[0].message).toContain("No email price");
    expect(ui.apiProblem({ message: "x", body: { errorCode: "RESEND_TOO_EARLY", earliestAt: "2026-12-15T10:00:00Z" } }).earliestAt).toBe("2026-12-15T10:00:00Z");
    expect(ui.apiProblem({ message: "x", body: { errorCode: "FIELD_NOT_PERMITTED", fields: ["leads.email"] } }).fields).toEqual(["leads.email"]);
    expect(fieldForInputPath("abTest.variants.0.subject")).toBe("campaign-ab");
    expect(fieldForInputPath("recurrence.byWeekday")).toBe("campaign-schedule");
    expect(fieldForInputPath("nope")).toBeNull();
  });
});

describe("composer payload and schedule", () => {
  const today = "2026-12-14";
  it("a one-time local time becomes an instant with WP-3E's DST rule (gap → next valid minute)", () => {
    const draft = { ...scheduleDraftFrom(null, "America/New_York", today), mode: "ONE_TIME" as const, timezone: "America/New_York", date: "2027-03-14", time: "02:30" };
    const payload = schedulePayload(draft);
    expect(payload.scheduledAt).toBe("2027-03-14T07:00:00.000Z");
    expect(payload).toMatchObject({ scheduleTimezone: "America/New_York", recurrence: null, missedRunPolicy: { lateSend: false }, quietHours: { enabled: true, start: "21:00", end: "09:00" } });
  });
  it("a recurring schedule sends only its frequency's fields and one end; late send is capped at 24 h", () => {
    const base = scheduleDraftFrom(null, "Asia/Kolkata", today);
    const draft = { ...base, mode: "RECURRING" as const, recurrence: { freq: "MONTHLY" as const, interval: 1, time: "09:00", byWeekday: ["MO"], byMonthDay: -1, startDate: today, until: "2027-06-30", count: 5 }, endKind: "UNTIL" as const, lateSend: true, lateSendMaxMinutes: 5000 };
    const payload = schedulePayload(draft);
    expect(payload.recurrence).toEqual({ freq: "MONTHLY", time: "09:00", byMonthDay: -1, startDate: today, until: "2027-06-30" });
    expect(payload.scheduledAt).toBeNull();
    expect(payload.missedRunPolicy).toEqual({ lateSend: true, lateSendMaxMinutes: 1440 });
    expect(updateCampaignSchema.safeParse({ expectedLockVersion: 1, ...payload }).success).toBe(true);
  });
  it("the whole payload is accepted by the strict server schema; repeating forces a live audience; empty UTM values are dropped", () => {
    const draft = composerDraftFrom(campaign({ abTest: { variants: [{ key: "B", subject: "", templateId: null, senderIdentityId: null }], testPercent: 20, metric: "CLICKS", windowHours: 24, winnerRule: "MANUAL" } }), "Asia/Kolkata", today);
    draft.utm = { utm_source: " newsletter ", utm_medium: "" };
    draft.schedule = { ...draft.schedule, mode: "RECURRING" };
    draft.maxRecipients = "5000";
    const payload = composerPayload(draft);
    expect(payload.audiencePolicy).toBe("DYNAMIC");
    expect(payload.utmDefaults).toEqual({ utm_source: "newsletter" });
    expect(payload.abTest?.variants[0].subject).toBe("Visit us");
    expect(updateCampaignSchema.safeParse({ expectedLockVersion: 1, ...payload }).success).toBe(true);
    expect(composerPayload({ ...draft, audience: { type: "LEAD_LIST", leadListId: "" } }).audience).toBeNull();
  });
  it("client checks mirror the server's for name, caps and the one-time time", () => {
    const draft = composerDraftFrom(null, "Asia/Kolkata", today);
    draft.maxRecipients = "abc";
    draft.schedule = { ...draft.schedule, mode: "ONE_TIME", time: "" };
    expect(Object.keys(composerClientErrors(draft)).sort()).toEqual(["campaign-max-recipients", "campaign-name", "campaign-schedule"]);
  });
  it("server: a valid recurring draft passes submit validation; an invalid one names the code; a past one-time time is SCHEDULE_IN_PAST", () => {
    const now = new Date("2026-12-14T10:00:00Z");
    const base = { name: "x", subject: "s", body: "b", category: "MARKETING", audienceType: "LEAD_LIST", audienceConfig: { leadListId: "l1" }, audiencePolicy: "DYNAMIC", maxRecipients: 10, trackingMode: "ON", quietHours: { enabled: true, start: "21:00", end: "09:00" } };
    expect(draftValidationErrors({ ...base, recurrence: { freq: "WEEKLY", time: "09:00", byWeekday: ["MO"], startDate: "2026-12-15" }, scheduleTimezone: "Asia/Kolkata" }, now)).toEqual([]);
    expect(draftValidationErrors({ ...base, recurrence: { freq: "WEEKLY", time: "09:00", startDate: "2026-12-15" } }, now)).toContain("RECURRENCE_INVALID");
    expect(draftValidationErrors({ ...base, scheduledAt: "2026-12-13T10:00:00Z" }, now)).toContain("SCHEDULE_IN_PAST");
    expect(draftValidationErrors({ ...base, recurrence: { freq: "DAILY", time: "09:00", startDate: "2020-01-01", until: "2020-02-01" } }, now)).toContain("RECURRENCE_NO_FUTURE_OCCURRENCE");
  });
  it("filter AST ↔ the filter builder keeps conditions and logic", () => {
    const ast = [{ logic: "OR" as const, conditions: [{ field: "status", operator: "equals", value: "NEW" }] }];
    expect(filterConfigToAst(astToFilterConfig(ast))).toEqual(ast);
    expect(filterConfigToAst(astToFilterConfig([]))).toEqual([]);
  });
});

describe("actions and timeline", () => {
  it("offers what the state machine allows, by right; nobody gets approve without the right", () => {
    expect(campaignActionsFor(campaign({ status: "PENDING_APPROVAL" }), { manage: true, approve: true }).map((a) => a.action)).toEqual(["approve", "reject", "withdraw"]);
    expect(campaignActionsFor(campaign({ status: "PENDING_APPROVAL" }), { manage: true, approve: false }).map((a) => a.action)).toEqual(["withdraw"]);
    expect(campaignActionsFor(campaign({ status: "APPROVED" }), { manage: true, approve: false }).map((a) => a.action)).toEqual(["launch", "reopen", "cancel"]);
    expect(campaignActionsFor(campaign({ status: "APPROVED", scheduledAt: "2027-01-01T00:00:00Z" }), { manage: true, approve: false }).map((a) => a.action)).toContain("schedule");
    expect(campaignActionsFor(campaign({ status: "RUNNING" }), { manage: true, approve: true }).map((a) => a.action)).toEqual(["pause", "cancel"]);
    expect(campaignActionsFor(campaign({ status: "PAUSED" }), { manage: true, approve: true }).map((a) => a.action)).toEqual(["resume", "cancel"]);
    expect(campaignActionsFor(campaign({ status: "COMPLETED" }), { manage: true, approve: true })).toEqual([]);
    expect(campaignActionsFor(campaign({ status: "PENDING_APPROVAL" }), { manage: true, approve: true }).find((a) => a.action === "reject")?.reason).toBe("required");
  });
  it("the timeline is ordered and names the approval basis and run outcomes", () => {
    const events = campaignTimeline(campaign({ status: "COMPLETED", submittedAt: "2026-12-14T04:10:00Z", approvedAt: "2026-12-14T04:10:01Z", approvalBasis: "NO_POLICY", updatedAt: "2026-12-14T06:00:00Z" }),
      [{ id: "v1", versionNumber: 1, contentHash: "abcdef1234567890", createdBy: "u1", createdAt: "2026-12-14T04:10:00Z" }],
      [{ id: "r1", kind: "ONE_TIME", parentRunId: null, status: "COMPLETED", statusReason: null, versionId: "v1", createdAt: "2026-12-14T05:00:00Z", startedAt: "2026-12-14T05:00:00Z", finishedAt: "2026-12-14T05:30:00Z", releaseAt: null, counts: {}, waitingReason: null, ab: null }]);
    expect(events.map((event) => event.title)).toEqual(["Draft created", "Version 1 frozen", "Submitted", "Approved", "Send started", "Send: completed", "Now: Completed"]);
    expect(events.find((event) => event.title === "Approved")?.detail).toBe("no approval rule applied");
    // UI audit CA-08: no content fingerprint in the timeline.
    expect(events.find((event) => event.title === "Version 1 frozen")?.detail).toBeUndefined();
    expect(JSON.stringify(events)).not.toContain("abcdef");
  });
});

describe("screens (static render)", () => {
  it("status badge: the status in words (the list itself is in tests/campaign-directory.test.ts)", () => {
    const html = render(createElement(CampaignStatusBadge, { status: "SCHEDULED" }));
    expect(html).toContain('data-campaign-status="SCHEDULED"');
    expect(html).toContain("Scheduled");
    expect(render(createElement(CampaignStatusBadge, { status: "PENDING_APPROVAL" }))).toContain("Waiting for approval");
  });

  it("calendar: grouped by day with headings, other zones, DST and quiet hours", () => {
    const html = render(createElement(CampaignCalendar, { timeZone: "Asia/Kolkata", truncated: true, entries: [{
      source: "SCHEDULED", campaignId: "c1", campaignName: "Open day", occurrenceKey: "k", occurrenceAt: "2027-03-14T07:00:00Z", scheduleTimezone: "America/New_York",
      scheduleLocalDateTime: "2027-03-14T03:00", workspaceLocalDateTime: "2027-03-14T12:30", kind: "RECURRING", dstAdjustment: "GAP_NEXT_VALID_MINUTE", quietHoursReleaseAt: null, runId: null, runStatus: null, runReason: null,
    }] }));
    expect(html).toContain('id="calendar-day-2027-03-14"');
    // UI audit CA-09: days and local times read as dates, not ISO.
    expect(html).toContain("Sun, 14 Mar</time>");
    expect(html).toContain("Sun, 14 Mar, 03:00 in America/New_York");
    expect(html).toContain("in America/New_York");
    expect(html).toContain("next valid minute");
    expect(html).toContain('role="status"');
    expect(html).toContain("Planned");
  });

  it("run monitor: progress bar, every count incl. Do not Email, held reason, waiting reason and the controls", () => {
    const held: ui.RunView = { id: "r1", kind: "ONE_TIME", parentRunId: null, status: "HELD", statusReason: "AUDIENCE_CAP_EXCEEDED", versionId: "v1", createdAt: "2026-12-14T05:00:00Z", startedAt: null, finishedAt: null, releaseAt: null, counts: { eligible: 200, dispatched: 50, skippedDoNotEmail: 7 }, waitingReason: "DAILY_CAP_EXCEEDED", ab: null };
    const html = render(createElement(RunCard, { run: held, canManage: true }));
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('data-count="skippedDoNotEmail"');
    expect(html).toContain("Skipped: Do not Email");
    expect(html).toContain("Held: ");
    expect(html).toContain("approved cap");
    expect(html).toContain("Today&#x27;s sending limit");
    expect(runProgress(held)).toEqual({ done: 50, total: 200, percent: 25 });
    const done: ui.RunView = { ...held, status: "COMPLETED", statusReason: null, waitingReason: null };
    const resend: ui.RunView = { ...held, id: "r2", kind: "RESEND", status: "DUE", parentRunId: "r1" };
    const monitor = render(createElement(RunMonitor, { runs: [done, resend], canManage: true, onResend: () => undefined, onCancelFollowUp: () => undefined }));
    expect(monitor).toContain("Resend to people who didn");
    expect(monitor).toContain("Cancel this resend");
    expect(render(createElement(RunMonitor, { runs: [done], canManage: false, onResend: () => undefined }))).not.toContain("Resend to people");
  });

  it("A/B results: the table, the caveats always, and the early choice needs a confirmation", () => {
    const test: ui.AbTestResultView = {
      runId: "r1", runStatus: "COMPLETED", metric: "OPENS", metricLabel: "Unique open rate (estimate)", windowHours: 24, window: { startsAt: "2026-12-14T05:30:00Z", endsAt: "2026-12-15T05:30:00Z", ended: false },
      testPercent: 20, holdout: 800, winnerRule: "MANUAL", ruleLabel: null, caveats: ab.caveatsFor("OPENS"), countedUntil: "2026-12-14T09:00:00Z",
      variants: [{ key: "A", delivered: 100, metricCount: 30, rate: 0.3, differenceFromAPoints: null, subject: "A subj" }, { key: "B", delivered: 100, metricCount: 40, rate: 0.4, differenceFromAPoints: 10, subject: "B subj" }],
      remainder: { runId: "r2", status: "DUE", releaseAt: null, winner: null, held: 800 },
    };
    const html = render(createElement(AbResults, { tests: [test], canManage: true, onChoose: () => undefined }));
    expect(html).toContain("30.0 %");
    expect(html).toContain("+10.0 points");
    expect(html).toContain(ab.AB_RESULTS_CAVEAT);
    expect(html).toContain(ab.AB_OPENS_CAVEAT);
    expect(html).toContain("Window open");
    expect(html).toContain("Results may still change");
    expect(html).toContain('role="radiogroup"');
    expect(html).toContain("Send nothing more to them");
    expect(html).not.toMatch(/significan|confiden|proven/i);
    expect(render(createElement(AbResults, { tests: [test], canManage: false, onChoose: () => undefined }))).not.toContain("Send nothing more");
  });

  it("resend summary: the caveat, estimate, earliest time and blocking problems", () => {
    const html = render(createElement(ResendSummary, { preview: { parentRunId: "r1", basis: "NOT_OPENED", caveat: ab.RESEND_CAVEAT, minDelayHours: 24, earliestAt: "2026-12-15T05:30:00Z", estimatedRecipients: 420, budgetRemaining: null, previousResends: 0, resendInProgress: false, problems: ["RESEND_REQUIRES_TRACKING"] } }));
    expect(html).toContain("data-resend-caveat");
    expect(html).toContain("Some people who read your email will receive it again.");
    expect(html).toContain("420");
    expect(html).toContain("Resends need open and click tracking");
  });

  it("estimate: eligible, credits, A/B split, money only when sent, problems and notes", () => {
    const estimate: ui.CampaignEstimateView = {
      records: 1000, eligibility: { exact: false, sampledRecords: 200, sampledEligible: 150, sampledExcluded: 50, byReason: { OPTED_OUT: 50 } }, eligibleEstimate: 750, recipientsToSend: 750,
      ab: { testRecipients: 150, perVariant: 75, held: 600, testPercent: 20, variants: 2 }, credits: { estimated: 750, perRecipient: 1, firstSend: 150 }, amount: null,
      balance: { availableNow: null, sufficient: false }, problems: ["INSUFFICIENT_CREDITS"], notes: ["n1"], campaignId: "c1", lockVersion: 1, generatedAt: "2026-12-14T10:00:00Z",
    };
    const html = render(createElement(EstimateSummary, { estimate }));
    expect(html).toContain("Can be emailed (estimate)");
    expect(html).toContain("up to 750");
    expect(html).toContain("600 held for the chosen version");
    expect(html).toContain("Do not Email or opted out");
    expect(html).toContain("Not enough email credits");
    expect(html).not.toContain("Value at the current price");
  });

  it("audience preview: the count, the breakdown and masked samples only", () => {
    const html = render(createElement(AudiencePreviewSummary, { preview: { sourceType: "LEAD_LIST", module: "LEAD", purposeKey: "newsletter", totalRecords: 3, fields: ["leads.email"],
      sample: { records: 3, complete: true, eligible: 2, excluded: 1, byReason: { NO_EMAIL: 1 } }, samples: [{ entityType: "LEAD", entityId: "l1", address: "a***@e***.com", eligible: true, reason: null }] } }));
    expect(html).toContain("a***@e***.com");
    expect(html).toContain("No email address");
    expect(html).toContain("Checked all of them");
    // UI audit CA-03: field names in words.
    expect(html).toContain("Fields used: Lead email");
    expect(html).not.toContain("leads.email");
  });

  it("analytics: \"Not measured\" for unmeasured values, workspace dates, percent rates, and the server's caveats incl. attributed-not-caused and opens-are-estimates", () => {
    const result: DatasetResultView = {
      key: "comm_campaign_summary", label: "Summary", columns: [{ key: "campaignName", label: "Campaign", kind: "text" }, { key: "openRateEstimate", label: "Open rate, estimate", kind: "rate" }, { key: "accepted", label: "Accepted", kind: "count" }],
      rows: [{ campaignName: "Open day", openRateEstimate: null, accepted: 1200 }],
      meta: { timeZone: "Asia/Kolkata", from: "2026-11-15", to: "2026-12-14", cohort: "send time", caveats: [CAVEATS.opens, CAVEATS.attribution], notApplicable: "It doesn't mean zero." },
    };
    const html = render(createElement(DatasetTable, { result, caption: "Summary" }));
    expect(html).toContain("Not measured");
    expect(html).not.toContain("N/A");
    expect(html).toContain("15/11/2026 to 14/12/2026");
    expect(html).not.toMatch(/2026-1[12]-|Asia\/Kolkata|LAST_ELIGIBLE/);
    expect(html).toContain("1,200");
    expect(html).toContain("Opens are estimates");
    expect(html).toContain(ATTRIBUTION_MODEL.label);
    expect(formatDatasetCell(0.1234, "rate")).toBe("12.3 %");
    expect(formatDatasetCell("2026-12-14", "text", "day")).toBe("14/12/2026");
    expect(formatDatasetCell("AWAITING_WINNER", "text", "abStage")).toBe("Awaiting winner");
    // A campaign's own name in capitals stays as it was typed; record ids are only in the CSV.
    expect(formatDatasetCell("DIWALI", "text", "campaignName")).toBe("DIWALI");
    const ids = render(createElement(DatasetTable, { result: { ...result, columns: [...result.columns, { key: "runId", label: "Run ID", kind: "text" }] } }));
    expect(ids).not.toContain("Run ID");
  });

  it("composer: labelled fields, the audience fieldset, schedule radios, tracking and A/B, and submit/review controls", () => {
    const html = render(createElement(CampaignComposer, { campaign: null }));
    for (const id of ["campaign-name", "campaign-subject", "campaign-template", "campaign-sender", "campaign-audience"]) {
      expect(html, id).toContain(`id="${id}"`);
    }
    // CA-15 (21 Dec 2026): caps, tracking/UTM and A/B start collapsed (summaries shown) for a new campaign.
    for (const id of ["campaign-max-recipients", "campaign-budget", "campaign-utm", "campaign-ab"]) expect(html, id).not.toContain(`id="${id}"`);
    expect(html).toContain("Opens and clicks are tracked, no UTM tags.");
    expect(html).toContain("No A/B test.");
    expect(html).toContain('aria-controls="campaign-caps"');
    expect(html).toContain('aria-label="Ready to submit"');
    expect(html).toContain('for="campaign-name"');
    expect(html).toContain('aria-label="When to send"');
    expect(html).toContain("Ask for a review before it can be sent");
    // CA-14: the cost check saves first.
    expect(html).toContain("Check recipients and cost");
    expect(html).toContain("Saves the draft first, then counts eligible recipients");
    // A campaign that holds caps and UTM tags opens those parts.
    const opened = render(createElement(CampaignComposer, { campaign: campaign({ maxRecipients: 500, budgetCredits: 900, utmDefaults: { utm_source: "newsletter" } }) }));
    for (const id of ["campaign-max-recipients", "campaign-budget", "campaign-tracking", "campaign-utm"]) expect(opened, id).toContain(`id="${id}"`);
    expect(opened).toContain("Track opens and clicks");
    expect(html).toContain('href="/dashboard/settings/messaging/email-routing"');
    // UI audit CA-11/X-01: the shared Select and RadioGroup, no native controls; CA-07 friendly UTM labels.
    expect(html).not.toMatch(/<select(?![^>]*aria-hidden="true")/); // Radix keeps a hidden, aria-hidden select for forms
    for (const input of html.match(/<input[^>]*type="radio"[^>]*>/g) ?? []) expect(input).toContain('aria-hidden="true"');
    expect(html).toContain('role="radio"');
    expect(html).toContain('aria-label="Audience at send time"');
    expect(opened).toContain("Source <span");
    expect(opened).toContain("The most credits one send may use.");
  });
});

describe("approval rules and the inbox", () => {
  const policy: PolicyView = { id: "p1", name: "Big sends", enabled: true, priority: 100, version: 2, conditions: { purposes: ["MARKETING"], minRecipients: 10000, recurringOnly: true }, levels: [{ approvers: { kind: "ANY_APPROVER" } }, { approvers: { kind: "ROLES", roleIds: ["r1"] } }], archivedAt: null };
  it("describes conditions and levels in words and renders labelled controls", () => {
    expect(conditionsText(policy)).toBe("Campaigns with purpose marketing, 10,000 or more recipients, repeating campaigns");
    expect(conditionsText({ conditions: {} })).toBe("Every email campaign");
    expect(levelsText(policy, [{ id: "r1", name: "Marketing lead" }])).toBe("Level 1: any approver; Level 2: role Marketing lead");
    const html = render(createElement(PolicyList, { policies: [policy], roles: [], users: [], onEdit: () => undefined, onToggle: () => undefined, onArchive: () => undefined }));
    expect(html).toContain('aria-label="Edit Big sends"');
    expect(html).toContain('aria-label="Remove Big sends"');
    expect(html).toContain('role="switch"');
  });
  it("the payload is the strict API shape (conditions only when set)", () => {
    expect(policyPayload({ name: " Big ", enabled: true, priority: "5", purposes: [], minRecipients: "", minBudgetCredits: "500", recurringOnly: false, levels: [{ kind: "USERS", userIds: ["u1"] }] }))
      .toEqual({ name: "Big", enabled: true, priority: 5, conditions: { minBudgetCredits: 500 }, levels: [{ approvers: { kind: "USERS", userIds: ["u1"] } }] });
  });
  it("the inbox reject dialog requires a reason for engine email campaigns; Review opens the campaign", () => {
    expect(rejectReasonRequest({ title: "Email campaign \"x\"", summary: "s", reasonRequired: true })).toMatchObject({ required: true, label: "Reason (required, shown to the requester)" });
    expect(rejectReasonRequest({ title: "Payout", summary: "s" })).toMatchObject({ required: false });
    expect(reviewHrefFor({ title: "t", summary: "s", reviewHref: "/dashboard/communications/campaigns/c1" }, "/dashboard/marketing")).toBe("/dashboard/communications/campaigns/c1");
    expect(reviewHrefFor({ title: "t", summary: "s", reviewHref: "https://evil.example" }, "/dashboard/marketing")).toBe("/dashboard/marketing");
  });
});
