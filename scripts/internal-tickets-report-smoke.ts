/**
 * Local-only real-database check of what the rest of the CRM does with internal tickets (docs/crm/modules/internal-tickets.md):
 *   - the report: its figures, dates in the workspace's zone, filters, and only the tickets each person can open;
 *     its file, and a scheduled one, hold what its owner sees;
 *   - the export of the list: the same tickets as the list, tab and answers included; no chat, notes or answers in it;
 *   - the lines on a lead's and an opportunity's activity: who gets them, paging, a merged lead, closed tickets;
 *   - handing over a person's open tickets; private ones the admin can't open are neither counted nor moved;
 *   - a privacy deletion and "Delete for good" take the lead's details out of the tickets and leave the tickets;
 *   - a ticket's files are among the workspace's stored files (what removing a workspace goes by).
 * Two temporary workspaces, removed afterwards. Works with row security on too (ENFORCE_TENANT_RLS=true).
 * Run: npx tsx scripts/internal-tickets-report-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { categoryConfigSchema } from "../src/lib/internal-tickets/category";
import { parseTicketListUrl, ticketListRequest } from "../src/lib/internal-tickets/list-url";
import { createTenantWithAdmin, getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { deleteLeadsForTenant } from "../src/lib/repositories/leads-postgres";
import { runPrivacyDeleteForLead } from "../src/lib/repositories/privacy-postgres";
import { createReportScheduleForTenant, processDueReportSchedules } from "../src/lib/repositories/report-schedules-postgres";
import { listStagesForType } from "../src/lib/repositories/stages-postgres";
import { presentReport } from "../src/lib/report-presentation";
import { createOpportunityTypeConfigForTenant } from "../src/lib/server/admin-modules";
import { createExportRequestForUser, getExportDownloadForUser, processExportRequest } from "../src/lib/server/exports";
import * as actions from "../src/lib/server/internal-tickets/actions";
import { saveTicketCategory } from "../src/lib/server/internal-tickets/categories";
import { uploadTicketFile } from "../src/lib/server/internal-tickets/files";
import { ticketFilters } from "../src/lib/server/internal-tickets/filters";
import { listTickets, readTicketDetail } from "../src/lib/server/internal-tickets/list";
import { readTicketMessages, sendTicketMessage } from "../src/lib/server/internal-tickets/messages";
import { raiseTicket } from "../src/lib/server/internal-tickets/raise";
import { getInternalTicketsReport } from "../src/lib/server/internal-tickets/report";
import { getRecordFeedForUser } from "../src/lib/server/record-feed";
import { emptyFromRecycleBin, listRecycleBinForTenant, restoreFromRecycleBin } from "../src/lib/server/recycle-bin";
import { reportExportSheets } from "../src/lib/server/report-export";
import { parseReportFilters } from "../src/lib/server/report-scope";
import { fetchTableExport } from "../src/lib/server/table-exports";
import { handOverRecords, handoverCounts } from "../src/lib/server/user-handover";
import { deletePrivateFile } from "../src/lib/storage/file-storage";
import { tableExportRequest } from "../src/lib/table-export-keys";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const doc = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const { Client } = require("pg");
  const direct = new Client({ connectionString: d.directDatabaseUrl() });
  await direct.connect();
  const q = async (sql: string, args: unknown[] = []) => (await direct.query(sql, args)).rows as any[];
  let checks = 0;
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: Promise<unknown>, pattern: RegExp, label: string) => { await assert.rejects(work, (error: any) => { assert.match(`${error?.message} ${error?.code ?? ""}`, pattern, label); return true; }, label); checks++; };
  const isolation = process.env.ENFORCE_TENANT_RLS;
  process.env.ENFORCE_TENANT_RLS = "false";
  const workspace = (name: string) => createTenantWithAdmin({ name: `${name} ${randomUUID().slice(0, 8)}`, adminName: "Demo Admin", adminEmail: `itr.${randomUUID().slice(0, 8)}@smoke.invalid`, adminPassword: "Smoke-Pass-2026!" });
  const { tenantId, userId: adminId } = await workspace("Ticket report");
  const other = await workspace("Ticket report other");
  process.env.ENFORCE_TENANT_RLS = isolation ?? "false";
  try {
    const setModule = (id: string, status: string) => q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'INTERNAL_TICKETS', $3) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), id, status]);
    for (const id of [tenantId, other.tenantId]) await setModule(id, "ENABLED");
    const roles: Record<string, string> = {};
    const role = async (name: string, permissions: object) => { const id = randomUUID(); roles[name] = id; await q(`insert into "Role" (id, "tenantId", name, permissions, "createdAt", "updatedAt") values ($1,$2,$3,$4,now(),now())`, [id, tenantId, name, JSON.stringify(permissions)]); };
    const modules = { leads: "full", opportunities: "full", activities: "full", reports: "full", internalTickets: "write" };
    await role("Agent", { modules, recordAccess: "OWN" });
    await role("Sees all", { modules, recordAccess: "ALL" });
    await role("No activities", { modules: { ...modules, activities: "none" }, recordAccess: "ALL" });
    await role("No tickets", { modules: { ...modules, internalTickets: "none" }, recordAccess: "ALL" });
    const ids: Record<string, string> = { admin: adminId };
    const person = async (key: string, name: string, roleName: string, managerId: string | null = null) => {
      ids[key] = randomUUID();
      await q(`insert into "User" (id, "tenantId", "roleId", email, name, password, "managerId", "updatedAt") values ($1,$2,$3,$4,$5,'x',$6,now())`, [ids[key], tenantId, roles[roleName], `${key}.${ids[key].slice(0, 8)}@smoke.invalid`, name, managerId]);
    };
    await person("boss", "Meera Boss", "Agent");
    await person("raiser", "Ravi Raiser", "Agent", ids.boss);
    await person("head", "Hema Head", "Agent");
    await person("anil", "Anil", "Agent", ids.head);
    await person("bina", "Bina", "Agent", ids.head);
    await person("outsider", "Omar Outsider", "Sees all");
    await person("notes", "Nisha Notes", "No activities");
    await person("closed", "Charu Closed", "No tickets");
    const EVERYONE = ["admin", "boss", "raiser", "head", "anil", "bina", "outsider", "notes"];
    const as = async <T>(key: string, work: (user: any) => Promise<T>): Promise<T> => {
      const [{ roleId }] = await q(`select "roleId" from "User" where id = $1`, [ids[key]]);
      return runWithTenantContext({ tenantId, userId: ids[key], roleId }, async () => work(await getCurrentUserById(ids[key])));
    };
    const elsewhere = <T>(work: (user: any) => Promise<T>) => runWithTenantContext({ tenantId: other.tenantId, userId: other.userId, roleId: null }, async () => work(await getCurrentUserById(other.userId)));

    const config = (value: object = {}) => categoryConfigSchema.parse(value);
    const category = (name: string, input: object) => as("admin", (user) => saveTicketCategory(user, null, { name, config: config(), ...input } as any));
    const fees = await category("Fee corrections", { targets: [{ kind: "USER", targetId: ids.anil }, { kind: "USER", targetId: ids.bina }] });
    const letters = await category("Letters", {
      targets: [{ kind: "USER", targetId: ids.bina }],
      config: config({ sharing: { method: "NONE" }, questions: [{ id: "q1", label: "Student's phone", type: "TEXT", leadField: "phone" }, { id: "q2", label: "Kind", type: "CHOICE", options: ["Bonafide", "Transfer"] }] }),
    });
    const salary = await category("Salary", { visibility: "PRIVATE", namedUserIds: [ids.head], targets: [{ kind: "USER", targetId: ids.anil }] });
    const raise = (key: string, categoryId: string, subject: string, extra: object = {}) => as(key, (user) => raiseTicket(user, { categoryId, subject, body: doc("Please check"), ...extra }));
    const set = (id: string, values: Record<string, unknown>) => { const columns = Object.keys(values); return q(`update "InternalTicket" set ${columns.map((column, index) => `"${column}" = $${index + 2}`).join(", ")} where id = $1`, [id, ...Object.values(values)]); };
    /** A ticket with a history of its own: raised on `at`, first answered and solved so many minutes later. */
    const past = async (key: string, categoryId: string, subject: string, at: string, { reply = null, solve = null, ...more }: { reply?: number | null; solve?: number | null; [column: string]: unknown } = {}) => {
      const { id } = await raise(key, categoryId, subject);
      const after = (minutes: number | null) => (minutes === null ? null : new Date(Date.parse(at) + minutes * 60_000));
      await set(id, { createdAt: at, openedAt: at, firstRepliedAt: after(reply), resolvedAt: after(solve), firstReplyDueAt: null, solveDueAt: null, ...more });
      return id;
    };
    const day = (date: string) => `${date}T06:00:00.000Z`;

    // ---- The report's figures
    const t1 = await past("raiser", fees.id, "Receipt is wrong", day("2026-11-10"), { reply: 30, solve: 600, waitedSeconds: 7200, status: "CLOSED", closedAt: day("2026-11-12"), handlerId: ids.anil });
    await past("raiser", fees.id, "Refund", day("2026-12-05"), { reply: 90, solve: 1200, status: "RESOLVED", wasLate: true, reopenCount: 1, handlerId: ids.bina });
    const t3 = await past("raiser", fees.id, "Fee plan", day("2026-12-06"), { status: "IN_PROGRESS", solveDueAt: day("2026-12-07"), handlerId: ids.anil });
    await past("outsider", letters.id, "Letter for a student", day("2026-12-07"));
    const t5 = await past("raiser", salary.id, "My salary slip", day("2026-12-08"), { solve: 5, status: "RESOLVED", handlerId: ids.anil });
    await past("outsider", fees.id, "Not needed", day("2026-12-09"), { status: "CANCELLED", handlerId: ids.anil });
    // Half past midnight on 1 December in India, still November in UTC.
    const t7 = await past("outsider", letters.id, "Second letter", "2026-11-30T19:00:00.000Z", { solve: 60, status: "CLOSED", closedAt: "2026-11-30T21:00:00.000Z", handlerId: ids.bina });
    const report = (key: string, filters: Record<string, string> = {}, categoryId: string | null = null) => as(key, (user) => getInternalTicketsReport(user, parseReportFilters(new URLSearchParams(filters), user.id), categoryId));
    const all = await report("admin");
    equal(all.totals, { raised: 6, solved: 3, open: 2, late: 2, reopened: 1, solveMedian: 480, solveAverage: 580, replyMedian: 60, replyAverage: 60 }, "totals: waiting isn't counted, cancelled is neither solved nor open, the private one isn't an admin's");
    const by = (rows: any[], name: string) => rows.map((row) => [row[name], row.raised, row.solved, row.open, row.late, row.solveMedian]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    equal(by(all.byCategory, "category"), [["Fee corrections", 4, 2, 1, 2, 840], ["Letters", 2, 1, 1, 0, 60]], "by category");
    equal(by(all.byHandler, "handler"), [["Anil", 3, 1, 1, 1, 480], ["Bina", 2, 2, 0, 1, 630], [null, 1, 0, 1, 0, null]], "by person, and nobody yet");
    equal(all.byMonth.map((row) => [row.month, row.raised]), [["2026-11-01", 1], ["2026-12-01", 5]], "by month, in the workspace's own time zone");
    equal(all.categories.some((entry) => entry.name === "Salary"), false, "an admin who isn't named doesn't learn of the private category");
    equal((await report("admin", { from: "2026-12-01", to: "2026-12-06" })).totals.raised, 3, "dates are the workspace's days, both included");
    equal((await report("admin", { to: "2026-11-30" })).totals.raised, 1, "and nothing of the next day");
    equal((await report("admin", { owner: ids.bina })).totals.raised, 2, "one person");
    equal([(await report("admin", {}, letters.id)).totals.raised, (await report("admin", {}, salary.id)).totals.raised], [2, 0], "one category; a private one by its id gives nothing");
    equal((await report("admin", { from: "2020-01-01", to: "2020-01-31" })).totals, { raised: 0, solved: 0, open: 0, late: 0, reopened: 0, solveMedian: null, solveAverage: null, replyMedian: null, replyAverage: null }, "nothing in these dates");
    await set(t7, { createdAt: "2026-09-15T06:00:00.000Z" });
    equal((await report("admin")).byMonth.map((row) => [row.month, row.raised]), [["2026-09-01", 1], ["2026-10-01", 0], ["2026-11-01", 1], ["2026-12-01", 4]], "a month without tickets has its row");
    await set(t7, { createdAt: "2026-11-30T19:00:00.000Z" });

    // ---- Only what each person can open: the report and the list always agree
    const seen: Record<string, number> = {};
    for (const key of EVERYONE) {
      const [{ totals, byCategory, byHandler, byMonth }, list] = [await report(key), await as(key, (user) => listTickets(user, { limit: 200 }))];
      equal(totals.raised, list.total, `${key}: the report counts the tickets of their list`);
      for (const rows of [byCategory, byHandler, byMonth] as Array<Array<{ raised: number }>>) equal(rows.reduce((sum, row) => sum + row.raised, 0), totals.raised, `${key}: every table adds up`);
      seen[key] = totals.raised;
    }
    equal([seen.raiser, seen.boss, seen.outsider, seen.notes], [4, 3, 3, 0], "own tickets; a manager without the private one; nobody else's");
    equal((await report("head")).byCategory.some((row) => row.category === "Salary"), true, "the person named for the private category has it");
    await refused(report("closed"), /REPORT_ACCESS_DENIED|doesn't include|role/i, "a role without Internal Tickets can't open it");
    equal((await elsewhere((user) => getInternalTicketsReport(user))).totals.raised, 0, "another workspace has none of them");
    // The links lead to the same tickets.
    for (const key of ["admin", "raiser", "head"]) {
      const dates = { from: "2026-12-01", to: "2026-12-31" };
      const view = presentReport("internal_tickets", await report(key, dates), dates);
      for (const table of view.tables) for (const row of table.rows) if (row.href) {
        const state = parseTicketListUrl(row.href.split("?")[1]);
        equal((await as(key, (user) => listTickets(user, ticketFilters(ticketListRequest(state, state.tab!))))).total, row.cells.raised, `${key}: ${table.key} ${row.hrefLabel}`);
      }
    }

    // ---- Its file, asked for and scheduled
    const sheets = (key: string, chosen: object = {}) => as(key, (user) => reportExportSheets(user, "internal_tickets", chosen, "Asia/Kolkata", "data"));
    const file = await sheets("admin", { categoryId: fees.id });
    equal(file.sheets.map((sheet) => sheet.title), ["By category", "By person handling", "By month"], "three sheets");
    equal([file.sheets[0].rows[0].Category, file.sheets[0].rows[0].Raised], ["Fee corrections", 4], "with the category chosen on the screen");
    equal(JSON.stringify(await sheets("admin")).includes("Salary"), false, "the private category isn't in an admin's file");
    await refused(sheets("closed"), /REPORT_ACCESS_DENIED|role/i, "nor any file for a role without it");
    const makeFile = async (key: string, input: object) => {
      const asked: any = await as(key, (user) => createExportRequestForUser(user, { moduleName: "REPORTS", exportType: "CSV", ...input }));
      const [{ status }] = await q(`select status from "ExportRequest" where id = $1`, [asked.id]);
      if (status !== "COMPLETED") await as(key, () => processExportRequest(asked.id) as Promise<unknown>);
      return (await as(key, (user) => getExportDownloadForUser(user, asked.id))).buffer.toString("utf8");
    };
    const reportCsv = await makeFile("raiser", { filters: { reportKind: "INBUILT", reportKey: "internal_tickets", reportFilters: {} } });
    equal([reportCsv.includes("Salary"), reportCsv.includes("Letters")], [true, false], "a person's report file holds their own tickets' categories only");
    const mail = (await q(`select email from "User" where id = $1`, [ids.boss]))[0].email;
    const schedule: any = await as("boss", (user) => createReportScheduleForTenant(user, { reportKey: "internal_tickets", format: "CSV", frequency: "MONTHLY", recipients: [mail] }));
    await q(`update "ReportSchedule" set "nextRunAt" = '2000-01-01T00:00:00Z' where id = $1`, [schedule.id]);
    const ran: any = await as("admin", () => processDueReportSchedules(new Date("2000-01-01T06:00:00Z")));
    const [scheduled] = await q(`select er."userId", er.filters from "ReportEmailDelivery" d join "ExportRequest" er on er.id = d."exportRequestId" where d."scheduleId" = $1`, [schedule.id]);
    equal([ran.processed.find((item: any) => item.scheduleId === schedule.id)?.status, scheduled?.userId, scheduled?.filters?.reportKey], ["SENT", ids.boss, "internal_tickets"], "a scheduled one is made as its owner");

    // ---- The file of the list
    await as("anil", (user) => sendTicketMessage(user, t3, { kind: "NOTE", body: doc("Secret team note") }));
    await as("raiser", (user) => sendTicketMessage(user, t3, { body: doc("Something in the chat") }));
    await raise("outsider", letters.id, "Letter with answers", { answers: { q1: "+911234567890", q2: "Bonafide" } });
    const listFile = (key: string, address: string, tab: "raised" | "assigned" | "team" | "all") => makeFile(key, { filters: tableExportRequest("INTERNAL_TICKETS", ticketListRequest(parseTicketListUrl(address), tab)) });
    const lines = (csv: string) => csv.split("\n").slice(1).filter(Boolean).length;
    for (const key of ["admin", "raiser", "bina", "head", "outsider"]) for (const tab of ["raised", "assigned", "team", "all"] as const) for (const address of ["show=all", "", "show=RESOLVED,CLOSED", "late=1"]) {
      const request = ticketListRequest(parseTicketListUrl(address), tab);
      const [list, exported] = await as(key, async (user) => [await listTickets(user, { ...ticketFilters(request), limit: 200 }), await fetchTableExport(user, tableExportRequest("INTERNAL_TICKETS", request), "Asia/Kolkata")] as const);
      assert.deepEqual(exported.rows.map((row) => row.Number), list.items.map((item) => item.code), `${key} ${tab} ${address}`);
    }
    checks++;
    const csv = await listFile("admin", "show=all", "all");
    equal(csv.split("\n")[0], "Number,Subject,Category,Status,Priority,Raised by,Raised for,Handled by,Assigned team,Linked to,Time to solve ends,Late,Times reopened,Raised,Resolved,Closed", "its columns");
    equal([lines(csv), /Secret|chat|1234567890|Bonafide|salary/i.test(csv)], [7, false], "every ticket an admin can open; no chat, note, answer or private ticket");
    equal([lines(await listFile("admin", "show=all", "raised")), lines(await listFile("outsider", "show=all", "raised"))], [0, 4], "the tab on screen is the one in the file");
    equal((await listFile("admin", `show=all&categoryId=${letters.id}&answer.q2=Bonafide`, "all")).includes("Letter with answers"), true, "an answer chosen as a filter counts");
    const chosen = await makeFile("admin", { filters: { ...tableExportRequest("INTERNAL_TICKETS", ticketListRequest(parseTicketListUrl("show=all"), "all")), selectedIds: [t1, t5] } });
    equal([lines(chosen), chosen.includes("Receipt is wrong")], [1, true], "chosen rows only, and never one they can't open");
    await refused(as("closed", (user) => createExportRequestForUser(user, { moduleName: "REPORTS", filters: tableExportRequest("INTERNAL_TICKETS") })), /EXPORT_NOT_ALLOWED/, "a role without the module gets no file");

    // ---- The lines on a record's activity
    const objects = Object.fromEntries((await q(`select name, id from "ObjectDefinition" where "tenantId" = $1`, [tenantId])).map((row) => [row.name, row.id]));
    const insertLead = async (name: string, more: Record<string, unknown> = {}) => {
      const all: Record<string, unknown> = { id: randomUUID(), tenantId, objectId: objects.lead, name, status: "NEW", ownerId: ids.raiser, createdBy: ids.raiser, tags: [], updatedAt: new Date(), ...more };
      const columns = Object.keys(all);
      await q(`insert into "Lead" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(all));
      return all.id as string;
    };
    const type: any = await as("admin", (user) => createOpportunityTypeConfigForTenant(user, { name: "Smoke type" }));
    const stageId = (await as("admin", (user) => listStagesForType(user, type.id)) as any[])[0].id;
    const insertOpportunity = async (leadId: string, title: string) => {
      const id = randomUUID();
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", "createdBy", "updatedAt", tags) values ($1,$2,$3,$4,$5,$6,$7,$8,$8,now(),'{}')`, [id, tenantId, objects.opportunity, leadId, type.id, stageId, title, ids.raiser]);
      return id;
    };
    const lead = await insertLead("Asha Verma", { phone: "+911234567890" });
    const opportunity = await insertOpportunity(lead, "MBA");
    const onLead = await raise("raiser", fees.id, "Fee question", { linkType: "LEAD", linkId: lead });
    const onOpportunity = await raise("raiser", fees.id, "Discount", { linkType: "OPPORTUNITY", linkId: opportunity });
    const hidden = await raise("outsider", salary.id, "A private matter", { linkType: "LEAD", linkId: lead });
    for (let index = 0; index < 3; index++) await q(`insert into "Note" (id, "tenantId", "entityType", "entityId", content, "authorId", "updatedAt") values ($1,$2,'LEAD',$3,$4,$5,now())`, [randomUUID(), tenantId, lead, `Note ${index}`, ids.raiser]);
    const feed = (key: string, entity: "LEAD" | "OPPORTUNITY" = "LEAD", id = lead, options: object = {}) => as(key, (user) => getRecordFeedForUser(user, entity, id, { tickets: true, ...options }));
    const ticketLines = async (...args: Parameters<typeof feed>) => (await feed(...args)).items.filter((item) => item.kind === "ticket").map((item) => item.title);
    const code = (ticket: { number: number }) => `IT-${ticket.number}`;
    const raised = (ticket: { number: number }, who = "Ravi Raiser") => `${who} raised internal ticket ${code(ticket)}`;
    equal(await ticketLines("raiser"), [raised(onOpportunity), raised(onLead)], "a lead has its own and its opportunity's tickets, without the private one");
    equal(await ticketLines("admin"), [raised(onOpportunity), raised(onLead)], "an admin the same");
    equal(await ticketLines("outsider"), [raised(hidden, "Omar Outsider")], "somebody who sees every lead gets only the ticket they can open");
    equal(await ticketLines("raiser", "OPPORTUNITY", opportunity), [raised(onOpportunity)], "an opportunity only its own");
    equal(await ticketLines("closed"), [], "none for a role without the module");
    equal((await as("raiser", (user) => getRecordFeedForUser(user, "LEAD", lead, {}))).items.some((item) => item.kind === "ticket"), false, "nor for a reader that doesn't ask for them");
    equal([await ticketLines("raiser", "LEAD", lead, { kind: "notes" }), (await feed("notes")).items.map((item) => item.kind)], [[], ["note", "note", "note"]], "not under Notes; a role without activities still reads its notes");
    await as("raiser", (user) => actions.addTicketFollowers(user, onLead.id, { userIds: [ids.notes] }));
    equal(await ticketLines("notes"), [raised(onLead)], "and a ticket it follows");
    const line = (await feed("raiser")).items.find((item) => item.title === raised(onLead))!;
    equal([line.excerpt, line.links[0]], ["Fee question", { label: `Open ticket ${code(onLead)}`, href: `/dashboard/internal-tickets/${onLead.id}` }], "with its subject and a link");
    await set(onLead.id, { status: "CLOSED", closedAt: new Date(), closedBy: null });
    equal([(await feed("raiser")).items[0].title, (await feed("raiser")).items[0].addedBy?.text], [`Internal ticket ${code(onLead)} was closed`, "Closed by itself"], "a closed one has a second line");
    // All at one moment, a page of one: nothing twice, nothing left out.
    const moment = new Date(Date.now() - 3_600_000);
    await q(`update "InternalTicket" set "createdAt" = $2, "closedAt" = case when "closedAt" is null then null else $2::timestamptz end where id = any($1::text[])`, [[onLead.id, onOpportunity.id], moment]);
    await q(`update "Note" set "createdAt" = $2 where "entityId" = $1`, [lead, moment]);
    const paged: string[] = [];
    let cursor: string | null = null;
    do { const page: any = await feed("raiser", "LEAD", lead, { limit: 1, cursor }); paged.push(...page.items.map((item: any) => item.id)); cursor = page.nextCursor; } while (cursor && paged.length < 20);
    equal([paged.length, new Set(paged).size, paged.sort()], [6, 6, (await feed("raiser")).items.map((item) => item.id).sort()], "page by page the same lines, each once");
    const kept = await insertLead("Asha V");
    await q(`update "Lead" set "mergedIntoId" = $2, "deletedAt" = now() where id = $1`, [lead, kept]);
    equal((await ticketLines("raiser", "LEAD", kept)).length >= 2, true, "after a merge they are on the lead that was kept");
    await q(`update "Lead" set "mergedIntoId" = null, "deletedAt" = null where id = $1`, [lead]);
    await refused(elsewhere((user) => getRecordFeedForUser(user, "LEAD", lead, { tickets: true })), /NOT_FOUND|FORBIDDEN|access/i, "another workspace can't read it");

    // ---- Handing over
    const secret = await raise("raiser", salary.id, "Another salary question");
    await q(`update "InternalTicket" set "handlerId" = $2 where id = any($1::text[])`, [[t3, onOpportunity.id, secret.id], ids.anil]);
    const handled = async (person: string) => (await q(`select id from "InternalTicket" where "tenantId" = $1 and "handlerId" = $2 and status in ('OPEN', 'IN_PROGRESS', 'WAITING_RAISER')`, [tenantId, ids[person]])).map((row) => row.id).sort();
    equal((await handled("anil")).includes(secret.id), true, "Anil handles a private one too");
    equal((await as("admin", (user) => handoverCounts(user, ids.anil))).tickets, 2, "the admin is offered the open ones they can open; the solved, cancelled and private ones aren't counted");
    const move = (to: string) => as("admin", (user) => handOverRecords(user, ids.anil, { newOwnerId: ids[to], kinds: ["tickets"] }));
    const toRaiser = await move("raiser");
    equal([toRaiser.moved, toRaiser.failures.map((entry) => entry.reason)], [0, ["it was raised by or for the new owner", "it was raised by or for the new owner"]], "never to the person who raised it");
    equal((await move("closed")).failures.map((entry) => entry.reason), Array(2).fill("the new owner's role doesn't include Internal Tickets"), "nor to a role without the module");
    equal(await move("bina").then(({ moved, failures }) => [moved, failures]), [2, []], "both move");
    equal(await handled("anil"), (await q(`select id from "InternalTicket" where "handlerId" = $1 and "visibility" = 'PRIVATE' and status in ('OPEN', 'IN_PROGRESS', 'WAITING_RAISER') order by id`, [ids.anil])).map((row) => row.id), "only the private ones stay");
    equal((await as("bina", (user) => readTicketDetail(user, t3))).handler?.name, "Bina", "the new person handles it");
    equal((await as("bina", (user) => readTicketMessages(user, t3))).items.filter((message) => message.event?.event === "REASSIGNED").map((message) => [message.event!.from, message.event!.to, message.event!.reason]), [["Anil", "Bina", "Handed over from Anil"]], "the chat says so");
    equal((await as("raiser", (user) => readTicketMessages(user, t3))).items.find((message) => message.event?.event === "REASSIGNED")?.event?.reason, undefined, "without the reason for the person who raised it");
    equal((await q(`select title from "Notification" where "userId" = $1 and data ->> 'ticketId' = $2 and title = 'Your ticket was assigned'`, [ids.raiser, t3])).length, 1, "who is told once");
    equal((await q(`select title from "Notification" where "userId" = $1 and data ->> 'event' = 'RECORDS_HANDED_OVER' and title = 'Anil''s records are now yours'`, [ids.bina])).length, 1, "the new person hears of it once for everything");
    equal((await move("bina")).moved, 0, "a second time there is nothing left");
    await setModule(tenantId, "DISABLED");
    equal("tickets" in await as("admin", (user) => handoverCounts(user, ids.anil)), false, "not offered with the module off");
    equal((await feed("raiser")).items.some((item) => item.kind === "ticket"), false, "and no lines on the lead");
    await refused(report("admin"), /MODULE_DISABLED|REPORT_ACCESS_DENIED/, "nor the report");
    await refused(as("admin", (user) => createExportRequestForUser(user, { moduleName: "REPORTS", filters: tableExportRequest("INTERNAL_TICKETS") })), /EXPORT_NOT_ALLOWED/, "nor a file");
    await setModule(tenantId, "ENABLED");

    // ---- A lead that goes for good
    const stored = async (id: string) => (await q(`select answers, "leadId", subject from "InternalTicket" where id = $1`, [id]))[0];
    const answers = { q1: "+911234567890", q2: "Transfer" };
    const about = (linkType: string, linkId: string) => raise("raiser", letters.id, "Letter for Asha", { linkType, linkId, answers });
    const gone = await insertLead("Leaving Lead", { phone: "+911234567890" });
    const goneOpportunity = await insertOpportunity(gone, "MBA");
    const [ofLead, ofOpportunity, unrelated] = [await about("LEAD", gone), await about("OPPORTUNITY", goneOpportunity), await about("LEAD", kept)];
    await as("admin", (user) => runPrivacyDeleteForLead(user, gone));
    equal([await stored(ofLead.id), (await stored(ofOpportunity.id)).answers], [{ answers: { q2: "Transfer" }, leadId: null, subject: "Letter for Asha" }, { q2: "Transfer" }], "a privacy deletion takes out what came from the lead, on its opportunity's tickets too, and leaves the ticket");
    equal((await stored(unrelated.id)).answers, answers, "another lead's ticket is untouched");
    const binItem = async (id: string) => (await as("admin", (user) => listRecycleBinForTenant(user, { type: "LEAD" }))).data.find((item) => item.recordId === id)!.id;
    const binned = await insertLead("Binned Lead", { phone: "+911234567890" });
    const [inBin, relinked] = [await about("LEAD", binned), await about("LEAD", binned)];
    await as("admin", (user) => deleteLeadsForTenant(user, [binned]));
    equal([(await stored(inBin.id)).answers, (await stored(inBin.id)).leadId], [answers, null], "in the recycle bin nothing is lost yet");
    const restored = await as("admin", async (user) => restoreFromRecycleBin(user, [await binItem(binned)]));
    equal([restored.failed.length, (await stored(inBin.id)).leadId], [0, binned], "and a restored lead has its tickets back");
    await as("admin", (user) => deleteLeadsForTenant(user, [binned]));
    await set(relinked.id, { leadId: kept });
    await as("admin", async (user) => emptyFromRecycleBin(user, [await binItem(binned)]));
    equal([(await stored(inBin.id)).answers, (await stored(relinked.id)).answers], [{ q2: "Transfer" }, answers], "deleted for good, the lead's details go; not from a ticket that is about another lead by now");
    const erased = await insertLead("Erased Lead", { phone: "+911234567890" });
    const ofErased = await about("LEAD", erased);
    await as("admin", (user) => deleteLeadsForTenant(user, [erased]));
    await as("admin", (user) => runPrivacyDeleteForLead(user, erased));
    equal((await stored(ofErased.id)).answers, { q2: "Transfer" }, "also a privacy deletion of a lead that is in the bin");

    // ---- A workspace that is removed takes the files of its tickets along
    const sent = await as("raiser", (user) => uploadTicketFile(user, { filename: "scan.txt", base64: Buffer.from("demo").toString("base64") }));
    equal((await q(`select o."storageDriver" from "InternalTicketFile" f join "FileObject" o on o.id = f."fileObjectId" where f.id = $1 and o."tenantId" = $2`, [sent.id, tenantId])).length, 1, "a ticket's file is listed with the workspace's stored files");
    console.log(`internal-tickets-report-smoke: ${checks} checks passed`);
  } finally {
    process.env.ENFORCE_TENANT_RLS = "false";
    const keys = (await q(`select "storageKey" from "FileObject" where "tenantId" = any($1::text[])`, [[tenantId, other.tenantId]])).map((row) => row.storageKey);
    for (const key of keys) await deletePrivateFile(key).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (const id of [tenantId, other.tenantId]) {
      for (const table of ["UserSession", "PasswordHistory"]) await q(`delete from "${table}" where "userId" in (select id from "User" where "tenantId" = $1)`, [id]).catch(() => undefined);
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
    await direct.end();
  }
}
main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
