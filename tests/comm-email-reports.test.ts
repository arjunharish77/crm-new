import { beforeEach, describe, expect, it, vi } from "vitest";

// Communications P2 WP-M: the basic tenant email report datasets and their route. Permissions (T01:
// Tenant Admin / all-records users for workspace datasets, Tenant Admin only for credits and
// suppressions, never partners), tenant isolation (the workspace in every statement is the session's),
// aggregates (total row first, status buckets reconcile to the total, rates from accepted, legacy
// rates N/A not zero, zero-filled days), the window, the CSV safety and the route codes.

type Sql = { text: string; values: unknown[] };
const db = vi.hoisted(() => ({
  statements: [] as Sql[],
  contexts: [] as unknown[],
  totals: {} as Record<string, unknown>,
  groups: [] as Array<Record<string, unknown>>,
  credit: { account: null as null | Record<string, unknown>, entries: [] as Array<Record<string, unknown>> },
  suppression: [] as Array<Record<string, unknown>>,
  flagColumn: true,
  flagChanges: [] as Array<Record<string, unknown>>,
}));

function answer(text: string, values: unknown[]) {
  db.statements.push({ text, values });
  if (/to_char\(now\(\) at time zone/.test(text)) return { rows: [{ today: "2026-12-14" }] };
  if (/^select now\(\) as now/.test(text)) return { rows: [{ now: new Date("2026-12-14T06:00:00Z") }] };
  if (/"featureFlags"/.test(text)) return { rows: [] };
  if (/from "CommunicationOutbox" o/.test(text)) return { rows: / as key,/.test(text) ? db.groups : [db.totals] };
  if (/from "CommunicationCreditEntry" e/.test(text)) return { rows: db.credit.entries };
  if (/"CommunicationCreditBucket"/.test(text)) return { rows: [{ n: "40" }] };
  if (/"CommunicationCreditReservation"/.test(text)) return { rows: [{ n: 2 }] };
  if (/from "CommunicationSuppressionEntry"/.test(text)) return { rows: db.suppression };
  if (/from "CommunicationSuppression" where/.test(text)) return { rows: [{ active: 3, added: 1 }] };
  if (/from pg_attribute/.test(text)) return { rows: [{ ok: db.flagColumn }] };
  if (/to_regclass\('public."LeadContactFlagChange"'\)/.test(text)) return { rows: [{ ok: true }] };
  if (/from "Lead"/.test(text)) return { rows: [{ n: 7 }] };
  if (/from "LeadContactFlagChange"/.test(text)) return { rows: db.flagChanges };
  return { rows: [] };
}

vi.mock("@/lib/db/transaction", () => ({
  withTransaction: vi.fn(async (ctx: unknown, fn: (client: unknown) => Promise<unknown>) => {
    db.contexts.push(ctx);
    return fn({ query: vi.fn(async (sql: string, values: unknown[] = []) => answer(String(sql).replace(/\s+/g, " ").trim(), values)) });
  }),
}));
vi.mock("@/lib/repositories/leads-postgres", () => ({
  buildLeadWhere: vi.fn((user: { tenantId: string }) => ({ sql: `where "tenantId" = $1 and "mergedIntoId" is null`, values: [user.tenantId] })),
}));
vi.mock("@/lib/server/comm-credits", () => ({
  loadCreditAccount: vi.fn(async () => db.credit.account),
  findPriceVersion: vi.fn(async () => ({ id: "price-1" })),
  getIncludedQuotaStatus: vi.fn(async () => ({ period: "2026-12", granted: 1000, remaining: 900 })),
}));
vi.mock("@/lib/server/comm-credit-admin", () => ({ getAvailableCreditsNow: vi.fn(async () => 940) }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined) }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);

import {
  EMAIL_REPORT_DATASETS, emailReportDays, emailReportWindow, messageCountsReconcile, parseEmailReportGroupBy, ratePercent,
} from "@/lib/communication-reports/datasets";
import { EmailReportError, canReadEmailReport, emailReportCsv, getEmailReportForTenant } from "@/lib/server/comm-email-reports";
import { GET as reportRoute } from "@/app/api/reports/inbuilt/email/[dataset]/route";

const admin = { id: "u-admin", tenantId: "t1", isTenantAdmin: true };
const allRecords = { id: "u-all", tenantId: "t1", isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { reports: "read" } } } };
const ownRecords = { id: "u-own", tenantId: "t1", isTenantAdmin: false, role: { permissions: { recordAccess: "OWN" } } };
const teamRecords = { id: "u-team", tenantId: "t1", isTenantAdmin: false, role: { permissions: { recordAccess: "TEAM" } } };
const partner = { id: "u-p", tenantId: "t1", isPartner: true, role: { permissions: { isPartnerRole: true, recordAccess: "ALL" } } };

const params = (value: Record<string, string> = {}) => new URLSearchParams(value);
const ctx = (dataset: string) => ({ params: Promise.resolve({ dataset }) });

beforeEach(() => {
  db.statements = [];
  db.contexts = [];
  db.totals = { total: 10, queued: 1, accepted: 6, unknownAcceptance: 1, failed: 1, blocked: 1, expired: 0, needsManualDecision: 1, latestChange: "2026-12-14T05:00:00Z" };
  db.groups = [];
  db.credit = { account: null, entries: [] };
  db.suppression = [];
  db.flagColumn = true;
  db.flagChanges = [];
  auth.requireCurrentUser.mockReset();
});

describe("dataset rules (pure)", () => {
  it("rates are percent with two decimals, null (no data) when nothing was accepted", () => {
    expect(ratePercent(1, 3)).toBe(33.33);
    expect(ratePercent(0, 50)).toBe(0);
    expect(ratePercent(5, 0)).toBeNull();
  });

  it("the window defaults to the last 30 days, swaps a reversed range and clamps to 366 days", () => {
    expect(emailReportWindow({}, "2026-12-14")).toEqual({ from: "2026-11-15", to: "2026-12-14", clamped: false });
    expect(emailReportWindow({ from: "2026-12-10", to: "2026-12-01" }, "2026-12-14")).toEqual({ from: "2026-12-01", to: "2026-12-10", clamped: false });
    expect(emailReportWindow({ from: "2020-01-01", to: "2026-12-14" }, "2026-12-14")).toEqual({ from: "2025-12-14", to: "2026-12-14", clamped: true });
    expect(emailReportWindow({ from: "2026-02-30" }, "2026-12-14").from).toBe("2026-11-15"); // invalid day ignored
    expect(emailReportDays({ from: "2026-12-12", to: "2026-12-14" })).toEqual(["2026-12-12", "2026-12-13", "2026-12-14"]);
  });

  it("group-by accepts only the dataset's dimensions", () => {
    expect(parseEmailReportGroupBy(EMAIL_REPORT_DATASETS.email_messages, "sender")).toBe("sender");
    expect(parseEmailReportGroupBy(EMAIL_REPORT_DATASETS.email_messages, "recipient")).toBe("status");
    expect(parseEmailReportGroupBy(EMAIL_REPORT_DATASETS.email_delivery, "status")).toBe("day");
    expect(parseEmailReportGroupBy(EMAIL_REPORT_DATASETS.email_credits, "day")).toBeNull();
  });

  it("status buckets reconcile to the total (T23 basic)", () => {
    expect(messageCountsReconcile({ total: 10, queued: 1, accepted: 6, unknownAcceptance: 1, failed: 1, blocked: 1, expired: 0, needsManualDecision: 1 })).toBe(true);
    expect(messageCountsReconcile({ total: 11, queued: 1, accepted: 6, unknownAcceptance: 1, failed: 1, blocked: 1, expired: 0, needsManualDecision: 0 })).toBe(false);
  });
});

describe("permissions (T01)", () => {
  it("workspace datasets: Tenant Admin or all-records access; admin datasets: Tenant Admin only; never partners", () => {
    const { email_messages: messages, email_delivery: delivery, email_credits: credits, email_suppressions: suppressions } = EMAIL_REPORT_DATASETS;
    for (const dataset of [messages, delivery, credits, suppressions]) expect(canReadEmailReport(admin, dataset)).toBe(true);
    expect(canReadEmailReport(allRecords, messages)).toBe(true);
    expect(canReadEmailReport(allRecords, delivery)).toBe(true);
    expect(canReadEmailReport(allRecords, credits)).toBe(false);
    expect(canReadEmailReport(allRecords, suppressions)).toBe(false);
    for (const user of [ownRecords, teamRecords, partner]) {
      for (const dataset of [messages, delivery, credits, suppressions]) expect(canReadEmailReport(user as never, dataset)).toBe(false);
    }
    expect(canReadEmailReport({ id: "x", tenantId: null, isTenantAdmin: true }, messages)).toBe(false);
    expect(canReadEmailReport({ id: "x", tenantId: "t1", role: { permissions: { modules: { admin: "full" } } } }, credits)).toBe(true);
  });

  it("refuses before any database read", async () => {
    await expect(getEmailReportForTenant(ownRecords, "email_messages")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getEmailReportForTenant(allRecords, "email_credits")).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getEmailReportForTenant(admin, "email_recipients")).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(getEmailReportForTenant({ id: "x", tenantId: null, isTenantAdmin: true }, "email_messages")).rejects.toBeInstanceOf(EmailReportError);
    expect(db.statements).toHaveLength(0);
  });
});

describe("email_messages", () => {
  it("total row first, groups after; the workspace in every statement is the session's", async () => {
    db.groups = [
      { key: "SENT", label: "SENT", total: 6, queued: 0, accepted: 6, unknownAcceptance: 0, failed: 0, blocked: 0, expired: 0, needsManualDecision: 0 },
      { key: "FAILED", label: "FAILED", total: 1, queued: 0, accepted: 0, unknownAcceptance: 0, failed: 1, blocked: 0, expired: 0, needsManualDecision: 0 },
    ];
    const report = await getEmailReportForTenant({ ...admin, tenantId: "t1" }, "email_messages", params({ from: "2026-12-01", to: "2026-12-14", tenantId: "t2" } as never));
    expect(report.groupBy).toBe("status");
    expect(report.window).toEqual({ from: "2026-12-01", to: "2026-12-14", clamped: false });
    expect(report.rows[0]).toMatchObject({ key: "__TOTAL__", total: 10, accepted: 6 });
    expect(messageCountsReconcile(report.rows[0] as never)).toBe(true);
    expect(report.rows.slice(1).map(row => row.key)).toEqual(["SENT", "FAILED"]);
    expect(report.metricVersion).toBe("email-basic-v1");
    expect(report.freshness).toMatchObject({ source: "LIVE", latestMessageChangeAt: "2026-12-14T05:00:00.000Z" });
    expect(db.contexts).toEqual([{ id: "u-admin", tenantId: "t1", roleId: null }]);
    const outbox = db.statements.filter(s => s.text.includes('from "CommunicationOutbox" o'));
    expect(outbox).toHaveLength(2);
    for (const statement of outbox) {
      expect(statement.values[0]).toBe("t1");
      expect(statement.values).not.toContain("t2");
      expect(statement.text).toContain(`o."tenantId" = $1 and o.channel = 'EMAIL'`);
      expect(statement.text).toContain("simulator.amazonses.com");
      // Never a recipient, subject, body or the legacy free-text error in the output columns.
      expect(statement.text).not.toMatch(/select[^;]*\bo\.(recipient|subject|body)\b(?!\))/);
    }
  });

  it("reason groups use stable codes only (free text becomes UNCLASSIFIED)", async () => {
    await getEmailReportForTenant(admin, "email_messages", params({ groupBy: "reason" }));
    const grouped = db.statements.find(s => / as key,/.test(s.text))!;
    expect(grouped.text).toContain("else 'UNCLASSIFIED' end as key");
  });

  it("days are zero-filled across the window", async () => {
    db.groups = [{ key: "2026-12-13", label: "2026-12-13", total: 4, queued: 0, accepted: 4, unknownAcceptance: 0, failed: 0, blocked: 0, expired: 0, needsManualDecision: 0 }];
    const report = await getEmailReportForTenant(admin, "email_messages", params({ groupBy: "day", from: "2026-12-12", to: "2026-12-14" }));
    expect(report.rows.map(row => [row.key, row.total])).toEqual([["__TOTAL__", 10], ["2026-12-12", 0], ["2026-12-13", 4], ["2026-12-14", 0]]);
  });

  it("an all-records user can read it; entry points get labels", async () => {
    db.groups = [{ key: "BULK", label: "BULK", total: 2 }, { key: "LEGACY", label: "LEGACY", total: 3 }];
    const report = await getEmailReportForTenant(allRecords, "email_messages", params({ groupBy: "entryPoint" }));
    expect(report.rows.slice(1).map(row => row.label)).toEqual(["Bulk send", "Own connector (legacy)"]);
  });
});

describe("email_delivery", () => {
  it("rates use accepted as the denominator; legacy rates are N/A, not zero; nothing accepted is no data", async () => {
    db.totals = { accepted: 200, delivered: 190, pending: 4, hardBounced: 4, softBounced: 2, complained: 1, rejected: 1, legacySent: 30, latestEvent: "2026-12-14T05:30:00Z", latestChange: "2026-12-14T05:31:00Z" };
    db.groups = [{ key: "2026-12-14", label: "2026-12-14", accepted: 0, delivered: 0, pending: 0, hardBounced: 0, softBounced: 0, complained: 0, rejected: 0, legacySent: 0 }];
    const report = await getEmailReportForTenant(admin, "email_delivery", params({ from: "2026-12-14", to: "2026-12-14" }));
    expect(report.rows[0]).toMatchObject({ accepted: 200, delivered: 190, deliveryRatePct: 95, hardBounced: 4, bounceRatePct: 2, complained: 1, complaintRatePct: 0.5, legacySent: 30, legacyDeliveryRatePct: "N/A" });
    expect(report.rows[1]).toMatchObject({ accepted: 0, deliveryRatePct: null, bounceRatePct: null, legacyDeliveryRatePct: null });
    expect(report.freshness.latestProviderEventAt).toBe("2026-12-14T05:30:00.000Z");
    const statement = db.statements.find(s => s.text.includes('from "CommunicationMessageEvent" e'))!;
    expect(statement.text).toContain(`not e."isSimulator"`);
    expect(statement.text).toContain(`e."tenantId" = o."tenantId"`);
  });
});

describe("email_credits", () => {
  it("not set up: no rows and a note (no data, not zero)", async () => {
    const report = await getEmailReportForTenant(admin, "email_credits");
    expect(report.rows).toEqual([]);
    expect(report.notes.join(" ")).toContain("aren't set up");
  });

  it("used per day with the balance available now", async () => {
    db.credit.account = { currency: "INR", postpaidEnabled: false, postpaidCapCredits: 0 };
    db.credit.entries = [{ key: "2026-12-13", reserved: 12, used: 10, released: 2, granted: 0, expired: 0, adjusted: 0, latestChange: "2026-12-13T10:00:00Z" }];
    const report = await getEmailReportForTenant(admin, "email_credits", params({ from: "2026-12-12", to: "2026-12-14" }));
    expect(report.rows[0]).toMatchObject({ key: "__TOTAL__", used: 10, reserved: 12, released: 2 });
    expect(report.rows.slice(1).map(row => [row.key, row.used])).toEqual([["2026-12-12", 0], ["2026-12-13", 10], ["2026-12-14", 0]]);
    expect(report.summary).toEqual(expect.arrayContaining([{ label: "Available now", value: 940 }, { label: "Waiting for provider confirmation", value: 2 }, { label: "Prepaid available", value: 40 }]));
    const entries = db.statements.find(s => s.text.includes('from "CommunicationCreditEntry" e'))!;
    expect(entries.values[0]).toBe("t1");
  });
});

describe("email_suppressions", () => {
  it("counts by reason, the older list, and Do not Email with changes by source", async () => {
    db.suppression = [{ reason: "HARD_BOUNCE", active: 5, added: 2, removed: 1, latest: "2026-12-10T00:00:00Z" }];
    db.flagChanges = [{ source: "UNSUBSCRIBE", added: 3, removed: 0, latest: null }, { source: "USER", added: 1, removed: 2, latest: null }];
    const report = await getEmailReportForTenant(admin, "email_suppressions");
    const byKey = Object.fromEntries(report.rows.map(row => [row.key, row]));
    expect(byKey["SUPPRESSION:HARD_BOUNCE"]).toMatchObject({ active: 5, addedInPeriod: 2, removedInPeriod: 1 });
    expect(byKey["SUPPRESSION:COMPLAINT"]).toMatchObject({ active: 0, addedInPeriod: 0, removedInPeriod: 0 });
    expect(byKey["LEGACY_SUPPRESSION:EMAIL"]).toMatchObject({ active: 3, addedInPeriod: 1, removedInPeriod: "N/A" });
    expect(byKey["DO_NOT_EMAIL:LEADS"]).toMatchObject({ active: 7, addedInPeriod: 4, removedInPeriod: 2 });
    expect(byKey["DO_NOT_EMAIL_SOURCE:UNSUBSCRIBE"]).toMatchObject({ active: "N/A", addedInPeriod: 3 });
    const leads = db.statements.find(s => s.text.includes('from "Lead"'))!;
    expect(leads.text).toContain(`"doNotEmail" = true`);
    expect(leads.values).toEqual(["t1", "t1"]);
  });

  it("Do not Email is N/A when the field doesn't exist yet", async () => {
    db.flagColumn = false;
    const report = await getEmailReportForTenant(admin, "email_suppressions");
    expect(report.rows.find(row => row.key === "DO_NOT_EMAIL:LEADS")).toMatchObject({ active: "N/A", addedInPeriod: "N/A" });
    expect(report.notes.join(" ")).toContain("isn't available");
  });

  it("Do not Email is N/A when the viewer's field permissions hide it", async () => {
    const hiddenAdmin = { ...admin, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { doNotEmail: "hidden" } } } }] };
    const report = await getEmailReportForTenant(hiddenAdmin, "email_suppressions");
    expect(report.rows.find(r => r.key === "DO_NOT_EMAIL:LEADS")).toMatchObject({ active: "N/A", addedInPeriod: "N/A", removedInPeriod: "N/A" });
    expect(report.notes.join(" ")).toContain("field permissions hide");
    expect(db.statements.some(s => s.text.includes('from "Lead"'))).toBe(false);
  });
});

describe("CSV export safety", () => {
  it("every cell goes through csvQuotedCell (formula injection neutralised)", () => {
    const csv = emailReportCsv({ rows: [{ label: "=HYPERLINK(\"http://x\")", total: 3, key: "@SUM(1)" }, { label: "Plain", total: -5, key: "+1" }] });
    expect(csv.split("\r\n")[0]).toBe(`"label","total","key"`);
    expect(csv).toContain(`"'=HYPERLINK(""http://x"")","3","'@SUM(1)"`);
    expect(csv).toContain(`"Plain","-5","+1"`);
    expect(emailReportCsv({ rows: [] })).toBe("");
  });
});

describe("route", () => {
  it("401 signed out, 403 without access, 404 unknown dataset", async () => {
    auth.requireCurrentUser.mockRejectedValueOnce(new Error("UNAUTHORIZED"));
    expect((await reportRoute(new Request("http://x/api/reports/inbuilt/email/email_messages"), ctx("email_messages"))).status).toBe(401);
    auth.requireCurrentUser.mockResolvedValueOnce(ownRecords);
    const forbidden = await reportRoute(new Request("http://x/api/reports/inbuilt/email/email_messages"), ctx("email_messages"));
    expect(forbidden.status).toBe(403);
    auth.requireCurrentUser.mockResolvedValueOnce(admin);
    expect((await reportRoute(new Request("http://x/api/reports/inbuilt/email/nope"), ctx("nope"))).status).toBe(404);
  });

  it("JSON no-store, and a CSV download", async () => {
    auth.requireCurrentUser.mockResolvedValue(admin);
    db.groups = [{ key: "SENT", label: "=cmd|' /C calc'!A0", total: 6 }];
    const json = await reportRoute(new Request("http://x/api/reports/inbuilt/email/email_messages?groupBy=sender"), ctx("email_messages"));
    expect(json.status).toBe(200);
    expect(json.headers.get("Cache-Control")).toBe("no-store");
    expect((await json.json()).reportKey).toBe("email_messages");
    const csv = await reportRoute(new Request("http://x/api/reports/inbuilt/email/email_messages?groupBy=sender&format=csv&from=2026-12-01&to=2026-12-14"), ctx("email_messages"));
    expect(csv.headers.get("Content-Type")).toContain("text/csv");
    expect(csv.headers.get("Content-Disposition")).toContain("email_messages-2026-12-01-to-2026-12-14.csv");
    expect(await csv.text()).toContain(`"'=cmd|' /C calc'!A0"`);
  });
});
