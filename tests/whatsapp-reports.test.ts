import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// WhatsApp reports, the message log and the connection log (owner decision W17, 25 Dec 2026): the sums
// behind the rates, reply times, the workspace's days, who sees whom, and how the pieces are wired into
// the report engine and the export flow. The same rules run against a real database, with figures
// written out by hand, in scripts/whatsapp-reports-smoke.ts.

// No database here: a stand-in transaction answers each statement by what it reads.
type Answer = [RegExp, (params: unknown[]) => unknown[]];
const db = vi.hoisted(() => ({ answers: [] as Array<[RegExp, (params: unknown[]) => unknown[]]>, calls: [] as Array<{ sql: string; params: unknown[] }> }));
const session = vi.hoisted(() => ({ user: null as Record<string, unknown> | null, whatsapp: false }));
const run = (sql: string, params: unknown[] = []) => {
  db.calls.push({ sql, params });
  return db.answers.find(([pattern]) => pattern.test(sql))?.[1](params) ?? [];
};
const tx = { query: async (sql: string, params?: unknown[]) => { const rows = run(sql, params); return { rows, rowCount: rows.length }; } };
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, work: (client: typeof tx) => unknown) => work(tx) }));
vi.mock("@/lib/server/phone", async (original) => ({ ...(await original<typeof import("@/lib/server/phone")>()), getTenantPhoneSettings: async () => ({ phoneDisplayFormat: "INTERNATIONAL" }) }));
vi.mock("@/lib/server/date-format", async (original) => ({ ...(await original<typeof import("@/lib/server/date-format")>()), getTenantTimeZone: async () => "Asia/Kolkata" }));
vi.mock("next/navigation", () => ({ usePathname: () => "/dashboard", useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: session.user }) }));
vi.mock("@/lib/api", () => ({ apiFetch: vi.fn(() => new Promise(() => undefined)) }));
vi.mock("@/components/auth/feature-gate", () => ({ useModuleEnabled: () => false, useFeature: () => true }));
vi.mock("@/hooks/use-communications-access", async () => {
  const nav = await import("@/lib/communications-navigation");
  return { useCommunicationsAccess: () => ({ access: nav.NO_COMMUNICATIONS_ACCESS, entitlements: null, loaded: true }) };
});
vi.mock("@/components/whatsapp/chat-provider", () => ({ useWhatsAppChat: () => ({ enabled: session.whatsapp, canSend: true, openLead: () => undefined, openChat: () => undefined, refresh: () => undefined }) }));

import { useNavigationItems } from "@/components/layout/use-navigation-items";
import { WhatsAppConnectionLog } from "@/components/whatsapp/connection-log";
import { WhatsAppLog } from "@/components/whatsapp/log/log-page";
import { WhatsAppReportFilters, whatsAppReportParams } from "@/components/whatsapp/reports/report-filters";
import { titleForPath } from "@/lib/page-titles";
import { canSeeReport, reportAudience } from "@/lib/report-access";
import { INBUILT_REPORT_OPTIONS, REPORT_GROUPS, reportStatus } from "@/lib/report-catalog";
import { REPORT_FILTER_SUPPORT } from "@/lib/report-filter-support";
import { presentReport, PRESENTED_REPORTS } from "@/lib/report-presentation";
import { EXPORTABLE_REPORTS } from "@/lib/server/report-export";
import { isTableExport, TABLE_EXPORT_CONTACTS } from "@/lib/server/table-exports";
import { noteHealth, recordHealth } from "@/lib/server/whatsapp/connection-log";
import { getMessageLogEntry, listMessageLog, parseLogFilters } from "@/lib/server/whatsapp/message-log";
import { MESSAGES_FROM, parseWhatsAppFilters, personConditions, PERSON_SQL, REPLIED_SQL, SOURCE_SQL, WaSql, type WaEnv } from "@/lib/server/whatsapp/report-scope";
import { tableNeedsLeadExport } from "@/lib/table-export-keys";
import { EXPORT_ROW_LIMIT, TABLE_EXPORT_LABELS } from "@/lib/export-labels";
import { eventKindName, eventResult, healthWords } from "@/lib/whatsapp/connection-log";
import {
  billingCategoryName, billingOrder, isWhatsAppReportKey, medianSeconds, outRates, REPLIED_WITHIN_DAYS, REPLY_BANDS, replyBand, share, sourceOf, STATUS_GROUP_KEYS, STATUS_GROUPS, statusGroupOf, STOP_PATTERN_SQL, STOP_WORDS,
  WHATSAPP_LOG_PATH, WHATSAPP_REPORT_KEYS, WHATSAPP_REPORTS,
} from "@/lib/whatsapp/reports";
import { isStopRequest, type MessageStatus } from "@/lib/whatsapp/rules";

const answers = (...list: Answer[]) => { db.answers = list; db.calls = []; };
const asked = (pattern: RegExp) => db.calls.filter((call) => pattern.test(call.sql));
beforeEach(() => { answers(); session.user = null; session.whatsapp = false; process.env.JWT_SECRET ??= "unit-test-secret-for-realtime-refs"; });

const TENANT = "t1";
const admin = { id: "u-admin", tenantId: TENANT, isTenantAdmin: true, role: { permissions: { recordAccess: "ALL", modules: { admin: "full" } } } };
const agent = { id: "u-agent", tenantId: TENANT, isTenantAdmin: false, role: { permissions: { recordAccess: "OWN", modules: { leads: "write", opportunities: "none", reports: "read" } } } };
const manager = { id: "u-manager", tenantId: TENANT, teamId: "team-a", isTenantAdmin: false, role: { permissions: { recordAccess: "TEAM", modules: { leads: "write", reports: "read" } } } };
const masked = { id: "u-masked", tenantId: TENANT, isTenantAdmin: false, role: { permissions: { recordAccess: "OWN", modules: { leads: "write" }, fieldPermissions: { leads: { phone: "hidden" } } } } };
const partner = { id: "u-partner", tenantId: TENANT, isPartner: true, role: { permissions: { isPartnerRole: true, recordAccess: "OWN", modules: { leads: "write" } } } };
const gate = { present: true, stopActive: false, tenantStatus: "ACTIVE", entitlements: { COMMUNICATIONS_WHATSAPP: { status: "ENABLED" } }, domainsEnabled: false, partnerAccess: true };
const on: Answer = [/./, () => [gate]];
// The page of a list, with nothing in it; and a person's own chats, two of them.
const PAGE = /^select m\.id from public\."WhatsAppMessage" m join/;
const noRows: Answer = [PAGE, () => []];
const twoChats: Answer = [/^select c\.id from public\."WhatsAppConversation" c/, () => [{ id: "chat-1" }, { id: "chat-2" }]];
const source = (path: string) => readFileSync(path, "utf8");
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

describe("rates", () => {
  it("delivery, read and reply are shares of what WhatsApp took; failure is a share of what was tried", () => {
    const rates = outRates({ sent: 10, delivered: 8, read: 3, replied: 5, failed: 4, notConfirmed: 1 });
    expect(rates).toEqual({ deliveryRate: 0.8, readRate: 0.3, replyRate: 0.5, failureRate: 4 / 15 });
  });
  it("nothing sent gives no rate at all, never 0%", () => {
    expect(outRates({ sent: 0, delivered: 0, read: 0, replied: 0, failed: 0, notConfirmed: 0 })).toEqual({ deliveryRate: null, readRate: null, replyRate: null, failureRate: null });
    expect(outRates({ sent: 0, delivered: 0, read: 0, replied: 0, failed: 3, notConfirmed: 0 }).failureRate).toBe(1);
  });
  it("a share never leaves 0 to 1, whatever the counts", () => {
    expect([share(5, 4), share(-1, 4), share(1, 0), share(0, 7)]).toEqual([1, 0, null, 0]);
  });
});

describe("reply times", () => {
  it("puts a wait in its band, the lower edge included", () => {
    expect([0, 299, 300, 1799, 1800, 7199, 7200, 86_399, 86_400, 900_000].map(replyBand)).toEqual(["under5", "under5", "under30", "under30", "under2h", "under2h", "under24h", "under24h", "over24h", "over24h"]);
    expect(replyBand(-5)).toBe("under5");
    expect(REPLY_BANDS.map((band) => band.under)).toEqual([300, 1800, 7200, 86_400, null]);
  });
  it("the usual wait is the middle value", () => {
    expect([medianSeconds([60, 120, 240, 360, 7140]), medianSeconds([60, 120, 240, 7140]), medianSeconds([42]), medianSeconds([])]).toEqual([240, 180, 42, null]);
  });
  it("what ends a wait is the inbox's own answer (a person's reply that didn't fail), and the bands in the query are the ones on the screen", () => {
    const text = source("src/lib/server/whatsapp/reports.ts");
    expect(text).toContain(`import { answerSql } from "@/lib/server/whatsapp/waiting";`);
    expect(text).toContain("const PERSON_REPLY = answerSql;");
    expect(source("src/lib/server/whatsapp/waiting.ts")).toContain("${alias}.direction = 'OUT' and ${alias}.source = 'USER' and ${alias}.status <> 'FAILED'");
    expect(text).toContain("REPLY_BANDS.map(");
    // Waiting now is the inbox's own rule, not a second copy of it.
    expect(text).toMatch(/import \{ WAITING_SQL \} from "@\/lib\/server\/whatsapp\/inbox"/);
  });
});

describe("the workspace's days", () => {
  const env = (filters: Partial<WaEnv["filters"]>): WaEnv => ({ user: admin as never, tenantId: TENANT, timeZone: "Asia/Kolkata", now: new Date("2026-12-25T10:00:00Z"), people: null, filters: { ...parseWhatsAppFilters(new URLSearchParams(), "u"), ...filters } });
  it("a date range is whole days of the workspace's calendar: from the first midnight there to the midnight after the last day", () => {
    const sql = new WaSql(env({ from: "2026-12-23", to: "2026-12-24" }));
    expect(sql.period(`m."occurredAt"`)).toBe(`(m."occurredAt" >= ((($2::date))::timestamp at time zone $3::text) and m."occurredAt" < ((($4::date) + 1)::timestamp at time zone $5::text))`);
    expect(sql.values).toEqual([TENANT, "2026-12-23", "Asia/Kolkata", "2026-12-24", "Asia/Kolkata"]);
  });
  it("a message's day is read in the workspace's time zone, and no dates means no condition", () => {
    const sql = new WaSql(env({}));
    expect(sql.period(`m."occurredAt"`)).toBe("true");
    expect(sql.day(`m."occurredAt"`)).toBe(`to_char(m."occurredAt" at time zone $2::text, 'YYYY-MM-DD')`);
    expect(sql.values).toEqual([TENANT, "Asia/Kolkata"]);
  });
  it("every message condition names the workspace first", () => {
    const sql = new WaSql(env({ numberId: "n1", connectionId: "k1", templateId: "tpl", source: "CAMPAIGN", direction: "OUT", status: "FAILED" }));
    const where = sql.messagesWhere();
    expect(where.startsWith(`m."tenantId" = $1`)).toBe(true);
    expect(where).toContain(`c."numberId" = $2::text`);
    expect(where).toContain(`n."connectionId" = $3::text`);
    expect(sql.values.slice(1)).toEqual(["n1", "k1", "OUT", ["FAILED"], "tpl", "CAMPAIGN"]);
  });
});

describe("who sees whom", () => {
  const bind = (values: unknown[]) => (value: unknown, type = "text") => { values.push(value); return `$${values.length + 1}::${type}`; };
  it("a message a person wrote is the sender's; every other message is the chat's lead's owner's", () => {
    expect(PERSON_SQL).toBe(`(case when m.source = 'USER' then m."sentBy" else ld."ownerId" end)`);
    expect(oneLine(MESSAGES_FROM)).toContain(`left join "Lead" ld on ld."tenantId" = c."tenantId" and ld.id = c."leadId" and ld."deletedAt" is null`);
    expect(SOURCE_SQL).toContain(`m."templateSnapshot" -> 'campaign' ->> 'id'`);
  });
  it("a counsellor's figures are narrowed to the people they may see; someone who sees everyone is not narrowed", () => {
    const values: unknown[] = [];
    expect(personConditions(["u-agent"], { ownerIds: null, teamId: null }, "person", bind(values))).toEqual(["person = any($2::text[])"]);
    expect(values).toEqual([["u-agent"]]);
    expect(personConditions(null, { ownerIds: null, teamId: null }, "person", bind([]))).toEqual([]);
  });
  it("choosing a person or a team only ever narrows further: both conditions hold together", () => {
    const values: unknown[] = [];
    const parts = personConditions(["u-agent"], { ownerIds: ["u-other"], teamId: "team-b" }, "person", bind(values));
    expect(parts).toHaveLength(3);
    expect(parts[0]).toBe("person = any($2::text[])");
    expect(parts[1]).toBe("person = any($3::text[])");
    expect(parts[2]).toContain(`member."tenantId" = $1 and member."teamId"::text = $4::text`);
    expect(values).toEqual([["u-agent"], ["u-other"], "team-b"]);
  });
  it("everyone who can open Reports gets the WhatsApp reports, except partner logins", () => {
    for (const key of WHATSAPP_REPORT_KEYS) {
      expect(reportAudience(key), key).toBe("EVERYONE");
      expect([canSeeReport(agent, key), canSeeReport(manager, key), canSeeReport(admin, key), canSeeReport(partner, key), canSeeReport(null, key)], key).toEqual([true, true, true, false, false]);
    }
  });
  it("the server asks for chat access and the people filter before it reads a figure", () => {
    const scope = source("src/lib/server/whatsapp/report-scope.ts"), reports = source("src/lib/server/whatsapp/reports.ts");
    expect(scope).toContain(`requireWhatsApp(tx, user, "read")`);
    expect(scope).toContain("visiblePeople(user as never)");
    expect(reports).toContain("assertReportAccess(user as never, key)");
    expect(reports).toContain(`"MODULE_DISABLED:COMMUNICATIONS_WHATSAPP"`);
  });
});

describe("replied and opt-outs", () => {
  it("replied is the campaign results' own rule: the customer wrote in that chat within 7 days after it went out", () => {
    expect(REPLIED_WITHIN_DAYS).toBe(7);
    const campaigns = oneLine(source("src/lib/server/marketing-whatsapp.ts"));
    // The same condition, word for word (there written with a literal 7).
    expect(campaigns).toContain(oneLine(REPLIED_SQL).replace(/^\(|\)$/g, "").replace(/\s+/g, " "));
  });
  it("a STOP reply is read in the database as rules.ts reads it", () => {
    const text = source("src/lib/whatsapp/rules.ts");
    expect(text).toContain(`(${STOP_WORDS.join("|")})`);
    const pattern = new RegExp(STOP_PATTERN_SQL.replaceAll("[[:space:]]", "\\s").replaceAll("[:space:]", "\\s"), "iu");
    for (const sample of ["STOP", "stop", " Stop ", "stop all.", "STOPALL", "Unsubscribe!", "opt out", "optout", "band karo", "बंद करो", "please stop", "stopping", "stop it", "START", "", "stop\n"]) {
      expect(pattern.test(sample), JSON.stringify(sample)).toBe(isStopRequest(sample));
    }
  });
});

describe("statuses, sources and billing categories in words", () => {
  it("every status falls in exactly one group", () => {
    const statuses: MessageStatus[] = ["RECEIVED", "QUEUED", "SENDING", "ACCEPTED", "SENT", "DELIVERED", "READ", "FAILED", "UNKNOWN"];
    expect(statuses.map(statusGroupOf)).toEqual(["RECEIVED", "WAITING", "WAITING", "SENT", "SENT", "DELIVERED", "READ", "FAILED", "UNKNOWN"]);
    expect(STATUS_GROUP_KEYS.flatMap((key) => [...STATUS_GROUPS[key].statuses]).sort()).toEqual([...statuses].sort());
    expect(STATUS_GROUPS.FAILED.label).toBe("Not delivered");
  });
  it("a campaign's message is an automation's with the campaign's mark", () => {
    expect([sourceOf({ direction: "IN", source: "CUSTOMER" }), sourceOf({ direction: "OUT", source: "USER" }), sourceOf({ direction: "OUT", source: "AUTOMATION" }), sourceOf({ direction: "OUT", source: "AUTOMATION", campaign: { id: "c" } })])
      .toEqual(["CUSTOMER", "CHAT", "AUTOMATION", "CAMPAIGN"]);
  });
  it("Meta's categories keep Meta's order, and a new one keeps its own name", () => {
    expect(["MARKETING", "utility", "authentication", "service", "marketing_lite", "", null].map(billingCategoryName)).toEqual(["Marketing", "Utility", "Authentication", "Service", "Marketing lite", null, null]);
    expect(["service", "marketing_lite", "utility", "marketing"].sort((a, b) => billingOrder(a) - billingOrder(b))).toEqual(["marketing", "utility", "service", "marketing_lite"]);
    // Counts only: nothing in the billing report reads or names an amount.
    expect(source("src/lib/server/whatsapp/reports.ts")).not.toMatch(/pricing\s*->>?\s*'(amount|price|cost)/i);
  });
});

describe("the reports in the report engine", () => {
  it("each one is in the library under WhatsApp, behind the WhatsApp switch, with its own filters", () => {
    expect(REPORT_GROUPS).toContain("WhatsApp");
    for (const key of WHATSAPP_REPORT_KEYS) {
      const option = INBUILT_REPORT_OPTIONS.find((item) => item.value === key);
      expect(option, key).toMatchObject({ category: "WhatsApp", endpoint: `/reports/inbuilt/whatsapp/${key}`, module: "COMMUNICATIONS_WHATSAPP" });
      expect(REPORT_FILTER_SUPPORT[key], key).toEqual({ dates: true, owner: true, whatsapp: [...WHATSAPP_REPORTS[key].filters] });
      expect(EXPORTABLE_REPORTS, key).toContain(key);
      expect(PRESENTED_REPORTS, key).toContain(key);
    }
    expect([isWhatsAppReportKey("whatsapp_messages"), isWhatsAppReportKey("toString"), isWhatsAppReportKey(null)]).toEqual([true, false, false]);
  });
  it("a workspace without WhatsApp doesn't see them in the library", () => {
    expect(reportStatus({ ...admin, moduleEntitlements: { COMMUNICATIONS_WHATSAPP: "DISABLED" } }, "whatsapp_messages")).toBe("off");
    expect(reportStatus({ ...admin, moduleAvailability: { COMMUNICATIONS_WHATSAPP: "HIDDEN" } }, "whatsapp_messages")).toBe("off");
    expect(reportStatus(partner, "whatsapp_messages")).toBe("denied");
  });
  it("each one says how it is counted and shows an empty state for nothing", () => {
    for (const key of WHATSAPP_REPORT_KEYS) {
      const view = presentReport(key, {});
      expect([view.empty, view.method.length > 40], key).toEqual([true, true]);
    }
  });
  it("rates on the page are the server's, and a figure links to the same messages in the log", () => {
    const view = presentReport("whatsapp_messages", { totals: { sent: 10, delivered: 8, read: 3, replied: 5, failed: 4, notConfirmed: 1, waiting: 1, received: 9, deliveryRate: 0.8, readRate: 0.3, replyRate: 0.5 }, trend: { grain: "day", rows: [] }, numbers: [], sources: [] }, { from: "2026-12-22", to: "2026-12-25" });
    expect(view.figures.map((figure) => [figure.label, figure.value, figure.hint ?? null])).toEqual([
      ["Sent", "10", "1 more waiting to send"], ["Delivered", "8", "80% of sent"], ["Read", "3", "30% of sent"], ["Replied", "5", "50% of sent"], ["Not delivered", "4", "1 more not confirmed"], ["Received", "9", null],
    ]);
    expect(view.figures[4].href).toBe(`${WHATSAPP_LOG_PATH}?from=2026-12-22&to=2026-12-25&status=FAILED`);
  });
});

describe("the message log", () => {
  it("is only ever read through the chats a person may open", async () => {
    answers(noRows, twoChats, on);
    await listMessageLog(agent as never, new URLSearchParams());
    // A role that doesn't see every lead: the chats are named first, by the chat's own rule...
    const [chats] = asked(/^select c\.id from public\."WhatsAppConversation" c/);
    expect(oneLine(chats.sql)).toMatch(/where c\."tenantId" = \$1 and exists \(select 1 from "Lead" l where .*l\."ownerId" = \$2.* limit 2001$/);
    expect(chats.params).toEqual([TENANT, "u-agent"]);
    // ...and the page keeps that rule in its own statement as well as the chats' names.
    const [page] = asked(PAGE);
    expect(oneLine(page.sql)).toMatch(/where m\."tenantId" = \$1 and c\."tenantId" = \$1 and exists \(select 1 from "Lead" l where .*l\."ownerId" = \$2.* and m\."conversationId" = any\(\$3::text\[\]\) order by m\."occurredAt" desc, m\.id desc limit 26$/);
    expect(page.params).toEqual([TENANT, "u-agent", ["chat-1", "chat-2"]]);
  });
  it("a person with more chats than can be named still has the chat's rule on every message", async () => {
    answers(noRows, [/^select c\.id from public\."WhatsAppConversation" c/, () => Array.from({ length: 2001 }, (_, index) => ({ id: `chat-${index}` }))], on);
    await listMessageLog(manager as never, new URLSearchParams());
    const [page] = asked(PAGE);
    expect(oneLine(page.sql)).not.toContain(`m."conversationId" = any(`);
    expect(oneLine(page.sql)).toMatch(/exists \(select 1 from "Lead" l where /);
  });
  it("someone who sees every lead walks the workspace's messages newest first, each named by workspace", async () => {
    answers(noRows, on);
    await listMessageLog(admin as never, new URLSearchParams({ limit: "50" }));
    const [page] = asked(PAGE);
    expect(asked(/^select c\.id from public\."WhatsAppConversation" c/)).toHaveLength(0);
    expect(oneLine(page.sql)).toContain(`from public."WhatsAppMessage" m join public."WhatsAppConversation" c on c."tenantId" = m."tenantId" and c.id = m."conversationId"`);
    expect(oneLine(page.sql)).toContain(`where m."tenantId" = $1 and c."tenantId" = $1 order by m."occurredAt" desc, m.id desc limit 51`);
  });
  it("a hidden phone number can't be found by typing its digits, and a name search still works", async () => {
    answers(noRows, on);
    await listMessageLog(masked as never, new URLSearchParams({ search: "98765" }));
    for (const statement of [...asked(PAGE), ...asked(/^select c\.id from public\."WhatsAppConversation" c/)]) expect(oneLine(statement.sql)).toMatch(/ and false\b/);
    expect(asked(PAGE)).toHaveLength(1);
    answers(noRows, on);
    await listMessageLog(masked as never, new URLSearchParams({ search: "Harsh" }));
    const sql = oneLine(asked(PAGE)[0].sql);
    expect(sql).not.toMatch(/ and false /);
    expect(sql).not.toContain(`c."contactPhone" like`);
  });
  it("the next page starts exactly where the last one ended, and a made-up place is refused", async () => {
    answers(noRows, on);
    await listMessageLog(admin as never, new URLSearchParams({ after: JSON.stringify(["2026-12-25T10:00:00.123456Z", "m-1"]) }));
    const [page] = asked(PAGE);
    expect(oneLine(page.sql)).toContain(`(m."occurredAt", m.id) < ($2::timestamptz, $3)`);
    expect(page.params.slice(1)).toEqual(["2026-12-25T10:00:00.123456Z", "m-1"]);
    for (const bad of ["x", JSON.stringify(["2026-12-25T10:00:00Z", "m-1"]), JSON.stringify(["2026-12-25T10:00:00.123456Z", "a b"]), JSON.stringify([1, 2])]) {
      await expect(listMessageLog(admin as never, new URLSearchParams({ after: bad }))).rejects.toMatchObject({ code: "REQUEST_INVALID" });
    }
  });
  it("reads its filters from the address and ignores what isn't one", () => {
    const filters = parseLogFilters(new URLSearchParams({ from: "2026-12-24", to: "2026-12-23", number: "n1", account: "k 1", direction: "in", status: "failed", template: "t1", source: "campaign", sender: "me", team: "team-a", lead: "l1", search: `  ${"x".repeat(100)}  `, owner: "u-other" }), "u-me");
    expect(filters).toMatchObject({ from: "2026-12-23", to: "2026-12-24", numberId: "n1", connectionId: null, direction: "IN", status: "FAILED", templateId: "t1", source: "CAMPAIGN", senderId: "u-me", teamId: "team-a", leadId: "l1", ownerIds: null });
    expect(filters.search).toHaveLength(80);
    expect(parseWhatsAppFilters(new URLSearchParams({ status: "SHOUTED", source: "x", direction: "sideways", owner: "me" }), "u-me")).toMatchObject({ status: null, source: null, direction: null, ownerIds: ["u-me"] });
  });
  it("a message in a chat the person may not open isn't there for them", async () => {
    answers([/from public\."WhatsAppMessage" m join/, () => []], on);
    await expect(getMessageLogEntry(agent as never, "m-1")).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
    const [read] = asked(/from public\."WhatsAppMessage" m join/);
    // The last one is the reader again, for whether they can open the chat's lead.
    expect(read.params).toEqual([TENANT, "u-agent", "m-1", "u-agent"]);
    expect(oneLine(read.sql)).toMatch(/where m\."tenantId" = \$1 and m\.id = \$3 and exists \(select 1 from "Lead" l/);
    await expect(getMessageLogEntry(admin as never, "not an id")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
  it("goes into a file only through the export flow, with the lead's name and number counted for approval", () => {
    expect(isTableExport("WHATSAPP_MESSAGES")).toBe(true);
    expect(TABLE_EXPORT_LABELS.WHATSAPP_MESSAGES).toBe("WhatsApp messages");
    expect(TABLE_EXPORT_CONTACTS.WHATSAPP_MESSAGES).toEqual(["name", "phone"]);
    expect(tableNeedsLeadExport("WHATSAPP_MESSAGES")).toBe(true);
    const page = source("src/components/whatsapp/log/log-page.tsx");
    expect(page).toContain(`<QueueExportButton moduleName="REPORTS" filters={tableExportRequest("WHATSAPP_MESSAGES", filterParams)}`);
    expect(page).not.toMatch(/downloadCsv|new Blob|exportName=/);
    expect(EXPORT_ROW_LIMIT).toBe(25_000);
  });
  it("is in the menu for whoever has the chat button, and named in the browser tab", () => {
    const menu = () => {
      let result: ReturnType<typeof useNavigationItems> | null = null;
      const Probe = () => { result = useNavigationItems(); return null; };
      renderToStaticMarkup(createElement(Probe));
      return result!.items.map((item) => ({ name: item.name, href: item.href }));
    };
    session.user = { id: "u1", tenantId: TENANT, role: { permissions: { modules: { leads: "full" } } } };
    expect(menu().map((item) => item.href)).not.toContain(WHATSAPP_LOG_PATH);
    session.whatsapp = true;
    expect(menu()).toContainEqual({ name: "WhatsApp log", href: WHATSAPP_LOG_PATH });
    session.user = partner;
    expect(menu().map((item) => item.href)).toContain(WHATSAPP_LOG_PATH);
    expect(titleForPath(WHATSAPP_LOG_PATH)).toBe("WhatsApp log · Communications · Unnatify");
  });
});

describe("first paint", () => {
  it("the log page and the connection log show their title and a placeholder while they load, never an empty page", () => {
    const page = renderToStaticMarkup(createElement(WhatsAppLog));
    expect(page).toContain(">WhatsApp log</h1>");
    expect(page.match(/role="status"/g)).toHaveLength(1);
    expect(renderToStaticMarkup(createElement(WhatsAppConnectionLog))).toContain("Loading the connection log");
    // The reports' own filters draw nothing for another report, and nothing until their choices arrive.
    expect(renderToStaticMarkup(createElement(WhatsAppReportFilters, { reportKey: "rep_performance", value: {}, onChange: () => undefined }))).toBe("");
    expect(renderToStaticMarkup(createElement(WhatsAppReportFilters, { reportKey: "whatsapp_messages", value: {}, onChange: () => undefined }))).toBe("");
    expect(whatsAppReportParams("whatsapp_reply_times", { number: "n1", template: "t1", source: "CHAT" })).toEqual({ number: "n1" });
    expect(whatsAppReportParams("rep_performance", { number: "n1" })).toEqual({});
  });
  it("the settings page has the connection log as a tab of its own, found by its name in the settings search", () => {
    expect(source("src/app/dashboard/settings/messaging/whatsapp/page.tsx")).toContain(`{ id: "connection-log", label: "Connection log", content: chatOn ? <WhatsAppConnectionLog /> : <PartOff`);
    expect(source("src/lib/settings-pages.ts")).toContain(`"connection log"`);
  });
});

describe("the connection log", () => {
  it("names an event's kind from the names of its parts, and never needs its content", () => {
    expect(eventKindName({ fields: ["messages"], messages: true, statuses: false, state: "PENDING" })).toBe("Messages from customers");
    expect(eventKindName({ fields: ["messages"], messages: true, statuses: true, state: "FAILED" })).toBe("Messages from customers, Delivery updates");
    expect(eventKindName({ fields: ["message_template_status_update"], messages: false, statuses: false, state: "PENDING" })).toBe("Template review");
    expect(eventKindName({ fields: ["something_new"], messages: false, statuses: false, state: "PENDING" })).toBe("Another notice from Meta");
    expect(eventKindName({ fields: [], messages: false, statuses: false, state: "PROCESSED" })).toBe("Not kept once it is processed");
    expect(eventKindName({ fields: [], messages: false, statuses: false, state: "FAILED" })).toBe("Couldn't be read");
    const server = source("src/lib/server/whatsapp/connection-log.ts");
    // The body itself is never selected: it is only looked into, for the names of its parts.
    expect(server).not.toMatch(/(?<!jsonb_typeof\(|jsonb_path_query\(|jsonb_path_exists\()e\.payload/);
    expect(server.match(/e\.payload/g)?.length).toBeGreaterThan(0);
    expect(server).toContain(`requireWhatsApp(tx, user, "admin")`);
  });
  it("says what became of an event, with the reason", () => {
    expect(eventResult({ state: "PROCESSED", errorCode: null, attempts: 1 })).toEqual({ result: "Processed", tone: "success", reason: null, code: null });
    expect(eventResult({ state: "PROCESSED", errorCode: null, attempts: 3 }).reason).toBe("Worked on try 3.");
    expect(eventResult({ state: "PROCESSED", errorCode: "ACCOUNT_NOT_CONNECTED", attempts: 1 })).toMatchObject({ result: "Skipped", tone: "warning", code: null });
    expect(eventResult({ state: "PENDING", errorCode: null, attempts: 0 })).toMatchObject({ result: "Waiting to be processed", reason: null });
    expect(eventResult({ state: "PENDING", errorCode: "LEAD_LOCKED", attempts: 2 })).toMatchObject({ result: "Being tried again", code: "LEAD_LOCKED" });
    expect(eventResult({ state: "FAILED", errorCode: "UNREADABLE", attempts: 1 })).toMatchObject({ result: "Failed", tone: "danger", reason: "Meta's event couldn't be read, so nothing was done with it.", code: null });
  });
  it("puts a connection's health in a word", () => {
    expect([healthWords("OK", null).label, healthWords("ERROR", null).label, healthWords("UNCHECKED", null).label, healthWords("OFF", "x").label]).toEqual(["Working", "Needs attention", "Not checked yet", "Switched off"]);
    expect(healthWords("ERROR", null).message).toBe("Meta refused the last check.");
    expect(healthWords("OK", "left over").message).toBeNull();
  });
  it("every way of setting the health also writes its history, as an audit line and no new table", () => {
    const connections = source("src/lib/server/whatsapp/connections.ts"), log = source("src/lib/server/whatsapp/connection-log.ts");
    expect(connections).toMatch(/export async function setHealth\([^)]*\) \{[\s\S]*?await recordHealth\(client, tenantId, id, by\);/);
    expect(connections).toContain("if (recheck) await recordHealth(tx, tenantId, id, user);");
    expect(log).toContain("await writeAuditRow(writer, {");
    expect(log).toContain("await recordHealth(tx, tenantId, connection.id);");
  });
  it("a history line that can't be written never undoes or stops the change it describes", async () => {
    const statements: string[] = [];
    const failing = { query: async (sql: string) => { statements.push(oneLine(sql).slice(0, 44)); if (/from public\."WhatsAppConnection" k/.test(sql)) throw new Error("the line's own read failed"); return { rows: [], rowCount: 0 }; } };
    await expect(recordHealth(failing as never, TENANT, "k1")).resolves.toBeUndefined();
    expect(statements.map((statement) => (statement.startsWith("select k.health") ? "the line's read" : statement))).toEqual(["savepoint whatsapp_health_line", "the line's read", "rollback to savepoint whatsapp_health_line", "release savepoint whatsapp_health_line"]);
    // A connection whose health is as its last line says gets no new line.
    const same = { query: async (sql: string) => ({ rows: /WhatsAppConnection/.test(sql) ? [{ health: "ERROR", healthCode: "TOKEN_INVALID", at: new Date(), createdBy: null, last: { health: "ERROR", healthCode: "TOKEN_INVALID" } }] : [], rowCount: 0 }) };
    await expect(noteHealth(same as never, TENANT, "k1")).resolves.toBe(false);
    await expect(noteHealth({ query: async () => ({ rows: [{ health: "UNCHECKED", healthCode: null, at: null, createdBy: null, last: null }], rowCount: 1 }) } as never, TENANT, "k1")).resolves.toBe(false);
  });
});

describe("migration 0212", () => {
  it("adds columns and indexes and fills one column; every index has its reason; nothing is removed", () => {
    const file = source("migrations/0212_whatsapp_settings_waiting_and_reports.sql");
    const statements = file.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n").split(";").map(oneLine).filter(Boolean);
    expect(statements.slice(0, 2)).toEqual(["set local lock_timeout = '5s'", "set local statement_timeout = '60s'"]);
    const columns = statements.filter((statement) => statement.startsWith("alter table"));
    for (const statement of columns) expect(statement).toMatch(/^alter table public\."WhatsApp(Template|Number|Conversation|WebhookEvent)" add column if not exists "/);
    expect(columns).toHaveLength(6);
    const indexes = statements.filter((statement) => statement.startsWith("create index"));
    const others = statements.slice(2).filter((statement) => !columns.includes(statement) && !indexes.includes(statement));
    expect(others).toHaveLength(1);
    expect(others[0]).toMatch(/^update public\."WhatsAppConversation" c set "waitingSince" = v\.since /);
    for (const statement of indexes) expect(statement).toMatch(/^create index if not exists "[A-Za-z_]+" on public\."[A-Za-z]+" \(/);
    expect(indexes.map((statement) => statement.replace(/^create index if not exists "[^"]+" on public\./, ""))).toEqual([
      `"WhatsAppConversation" ("tenantId", "waitingSince", id) where "waitingSince" is not null`,
      `"WhatsAppMessage" ("tenantId", "occurredAt" desc, id desc)`,
      `"WhatsAppWebhookEvent" ("connectionId", "receivedAt" desc)`,
      `"UserSession" ("tenantId", "createdAt" desc)`,
      `"ExportRequest" ("tenantId", "queuedAt" desc)`,
      `"AuditLog" ("tenantId", action, "createdAt")`,
      `"ReportEmailDelivery" ("tenantId", "exportRequestId")`,
    ]);
    expect(file.match(/-- migration-lint: allow index-on-existing-table: \S/g)).toHaveLength(indexes.length);
  });
});
