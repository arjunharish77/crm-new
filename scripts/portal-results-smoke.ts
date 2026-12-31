/**
 * Local-only real-database check (30 Dec 2026, docs/crm/PORTALS_2_PLAN.md decision 13): the results of a portal.
 *   - visits come from the daily counts; everything else is people's own accounts and submissions, and agrees with them;
 *   - everybody counts by the steps of the form they had; test submissions, other portals and workspaces never count;
 *   - form, programme, partner and campaign source narrow it; days are those of the workspace's time zone;
 *   - everybody with Portals gets the numbers, and only names of submissions they may open, as hidden as elsewhere;
 *   - the file has no names; 20,000 submissions answer in a second.
 * Temporary workspaces, removed afterwards. Run: tsx scripts/portal-results-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { createRequire } from "module";
import { Client } from "pg";
import type { PortalResults } from "../src/lib/portals/results";
import { getActingUserById } from "../src/lib/server/acting-user";
import { getPortalResultsReport, portalResults, portalResultsForAi } from "../src/lib/server/portals/results";
import { listSubmissions } from "../src/lib/server/portals/staff";
import { reportExportSheets } from "../src/lib/server/report-export";
import { as, localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const step = (id: string, title: string, showIf?: unknown) => ({ id, title, fields: [], ...(showIf ? { showIf } : {}) });
const form = (id: string, name: string, steps: unknown[]) => ({ id, name, purpose: "SUBMISSION", steps, submitLabel: "Send", successTitle: "Thanks", successText: "Thanks" });
const ZONE = 5.5 * 3_600_000;
const dayOf = (ago: number) => new Date(Date.now() + ZONE - ago * 86_400_000).toISOString().slice(0, 10);
/** Noon in the workspace, so many days ago. */
const noon = (ago: number) => new Date(`${dayOf(ago)}T12:00:00+05:30`);

/** Statistics for the tables that were just filled, as the database makes them by itself after a while. Only their owner can ask. */
async function counted(...tables: string[]) {
  const owner = new Client({ connectionString: createRequire(import.meta.url)("./db-utils.js").directDatabaseUrl() });
  await owner.connect();
  try { for (const table of tables) await owner.query(`analyze "${table}"`); } finally { await owner.end(); }
}

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (value: unknown, expected: unknown, label: string) => { assert.deepEqual(value, expected, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const tenantId = await make.workspace("Portal results smoke"), other = await make.workspace("Portal results smoke, another");
    for (const tenant of [tenantId, other]) {
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3) on conflict do nothing`, [randomUUID(), tenant, { generalSettings: { timezone: "Asia/Kolkata" } }]);
      for (const key of ["REPORTS", "PORTALS"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED')`, [randomUUID(), tenant, key]);
    }
    const modules = { leads: "full", portals: "read", reports: "read", exports: "full" };
    const admin = await make.admin(tenantId), stranger = await make.admin(other), person = (label: string, recordAccess: string, change: object = {}) => make.person(tenantId, label, { recordAccess, modules: { ...modules, ...change } });
    const [counsellor, manager, shy, noReports, none] = [await person("counsellor", "OWN"), await person("manager", "OWN", { portals: "full" }), await person("shy", "ALL"), await person("noreports", "ALL", { reports: "none" }), await person("none", "ALL", { portals: "none" })];
    const template = randomUUID();
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Shy', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { name: "hidden", phone: "hidden", email: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [shy.id, template]);

    // --- Two portals and somebody else's; a form that was changed, and one with a step not everybody gets ---
    const portal = async (tenant: string, name: string) => { const id = randomUUID(); await q(`insert into "Portal" (id, "tenantId", name, "packKey", draft, settings) values ($1, $2, $3, 'education', '{}', '{}')`, [id, tenant, name]); return id; };
    const [main, second, theirs] = [await portal(tenantId, "Admissions"), await portal(tenantId, "Second"), await portal(other, "Their portal")];
    const old = form("apply", "Application", [step("about", "About you"), step("school", "School"), step("papers", "Papers")]);
    const now = form("apply", "Application 2027", [step("about", "About you"), step("school", "School"), step("work", "Work", { match: "all", rules: [{ field: "works", is: "equals", value: "yes" }] }), step("papers", "Papers")]);
    const short = form("short", "Short form", [step("only", "One page")]);
    const version = async (portalId: string, number: number, tenant = tenantId) => { const id = randomUUID(); await q(`insert into "PortalVersion" (id, "tenantId", "portalId", number, document, "contentHash") values ($1, $2, $3, $4, '{}', $5)`, [id, tenant, portalId, number, id]); return id; };
    const [v1, v2] = [await version(main, 1), await version(main, 2)];
    const partnerUser = await make.person(tenantId, "partner", { isPartnerRole: true }), partner = randomUUID();
    await q(`insert into "PartnerProfile" (id, "tenantId", "userId", "legalBusinessName", "updatedAt") values ($1, $2, $3, 'Bright Futures', now())`, [partner, tenantId, partnerUser.id]);
    const [university, catalog, mba, bca] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Catalogue')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", name, "catalogId") values ($1, $2, 'North University', $3)`, [university, tenantId, catalog]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $3, $4, 'MBA'), ($2, $3, $4, 'BCA')`, [mba, bca, tenantId, university]);
    const feeId = randomUUID();
    await q(`insert into "PortalFee" (id, "tenantId", name, "amountMinor") values ($1, $2, 'Application fee', 50000)`, [feeId, tenantId]);

    let number = 0;
    const account = async (more: { portalId?: string; tenant?: string; ago?: number; source?: object; test?: boolean; lead?: string | null; name?: string; proven?: number | null } = {}) => {
      const id = randomUUID(), at = noon(more.ago ?? 5);
      await q(`insert into "PortalAccount" (id, "tenantId", "portalId", "isTest", name, email, "emailVerifiedAt", "leadId", source, "createdAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, more.tenant ?? tenantId, more.portalId ?? main, more.test ?? false, more.name ?? "Somebody", `${id.slice(0, 8)}@example.invalid`, more.proven === null ? null : more.proven === undefined ? at : noon(more.proven), more.lead ?? null, JSON.stringify(more.source ?? {}), at]);
      return id;
    };
    const begin = async (accountId: string, more: { form?: any; version?: string | null; last?: string; status?: string; ago?: number; idle?: number; sent?: number; firstSent?: number; test?: boolean; programme?: string; partnerId?: string; lead?: string | null; answers?: object; portalId?: string; tenant?: string } = {}) => {
      const id = randomUUID(), tenant = more.tenant ?? tenantId;
      await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", "isTest", number, "packKey", "formId", "versionId", form, title, subject, answers, "lastStep", status, "leadId", "partnerId", "submittedAt", "withdrawnAt", "createdAt", "updatedAt")
        values ($1, $2, $3, $4, $5, $6, 'education', $7, $8, $9, 'MBA, July', $10, $11, $12, $13, $14, $15, $16, case when $13 = 'WITHDRAWN' then $18::timestamptz end, $17, $18)`,
        [id, tenant, more.portalId ?? main, accountId, more.test ?? false, ++number, (more.form ?? old).id, more.version === undefined ? v1 : more.version, JSON.stringify(more.form ?? old), JSON.stringify(more.programme ? { programId: more.programme } : {}), JSON.stringify(more.answers ?? {}), more.last ?? null, more.status ?? "IN_PROGRESS",
          more.lead ?? null, more.partnerId ?? null, more.sent === undefined ? null : noon(more.sent), noon(more.ago ?? 5), noon(more.idle ?? more.sent ?? more.ago ?? 5)]);
      if (more.sent !== undefined) await q(`insert into "PortalSubmissionEvent" (id, "tenantId", "submissionId", kind, "actorKind", "createdAt") values ($1, $2, $3, 'SUBMITTED', 'PERSON', $4)`, [randomUUID(), tenant, id, noon(more.firstSent ?? more.sent)]);
      return id;
    };
    const charge = (submissionId: string, accountId: string, status: string, more: { opens?: boolean; paidAgo?: number; minor?: number } = {}) =>
      q(`insert into "PortalCharge" (id, "tenantId", "portalId", "submissionId", "accountId", "isTest", "feeId", kind, name, currency, "amountMinor", "payableMinor", "paidMinor", status, "opensForm", "paidAt") values ($1, $2, $3, $4, $5, false, $6, 'APPLICATION', 'Application fee', 'INR', $7, $7, $8, $9, $10, $11)`,
        [randomUUID(), tenantId, main, submissionId, accountId, feeId, more.minor ?? 50000, status === "PAID" ? more.minor ?? 50000 : 0, status, more.opens ?? false, status === "PAID" ? noon(more.paidAgo ?? 1) : null]);

    const mineLead = await make.lead(counsellor, "Asha Visible", "+919800011111"), farLead = await make.lead(admin, "Zorbina Kapoor", "+919811100022");
    // Six people; the seventh signed up and never started, and one a partner entered never proved the address.
    const people: string[] = [];
    for (let index = 0; index < 7; index++) people.push(await account({ lead: index === 0 ? mineLead : index === 1 ? farLead : null, name: index === 0 ? "Asha Visible" : index === 1 ? "Zorbina Kapoor" : `Person ${index}`, source: index === 2 ? { campaign: { utm_source: "google" } } : index === 3 ? { partnerId: partner } : {} }));
    const byPartner = await account({ source: { partnerId: partner, byPartner: true }, proven: null });
    await begin(people[0], { last: "about", lead: mineLead, idle: 2, programme: mba });                                             // waits at School
    await begin(people[1], { last: "about", lead: farLead, idle: 4, programme: mba });                                              // waits at School
    await begin(people[2], { form: now, version: v2, last: "school", idle: 1, answers: { works: "no" }, programme: bca });          // doesn't get Work: waits at Papers
    await begin(people[3], { form: now, version: v2, last: "school", idle: 3, answers: { works: "yes" }, programme: bca });         // waits at Work
    const paid = await begin(people[4], { last: "papers", status: "SUBMITTED", sent: 3 }); await charge(paid, people[4], "PAID", { paidAgo: 2 });
    const owes = await begin(people[5], { last: "papers", status: "REOPENED", sent: 0, firstSent: 3, idle: 0 }); await charge(owes, people[5], "DUE");
    await begin(byPartner, { last: "papers", status: "WAITING_PAYMENT", idle: 6, partnerId: partner });
    const closed = await begin(people[4], { idle: 5 }); await charge(closed, people[4], "DUE", { opens: true });                    // the form isn't open yet
    await begin(people[4], { last: "about", status: "WITHDRAWN", idle: 4 });
    // What must not count: a test, another portal, another workspace, and something from before these dates.
    const tester = await account({ test: true }); await begin(tester, { test: true, last: "about" });
    await begin(await account({ portalId: second }), { portalId: second, version: null, form: short });
    await begin(await account({ portalId: theirs, tenant: other, name: "Their person" }), { portalId: theirs, tenant: other, version: null });
    await begin(await account({ ago: 60 }), { ago: 60, last: "about" });
    const visits = (portalId: string, tenant: string, ago: number, kind: string, key: string, count: number) => q(`insert into "PortalDailyCount" ("tenantId", "portalId", day, kind, key, count) values ($1, $2, $3, $4, $5, $6)`, [tenant, portalId, dayOf(ago), kind, key, count]);
    await visits(main, tenantId, 5, "VISIT", "home", 40); await visits(main, tenantId, 4, "VISIT", "apply", 9); await visits(main, tenantId, 60, "VISIT", "home", 500); await visits(second, tenantId, 5, "VISIT", "home", 7); await visits(main, tenantId, 5, "STEP", "apply:about", 1); await visits(theirs, other, 5, "VISIT", "home", 1000);

    const load = async (who: Person) => (await getActingUserById(who.id)) as any;
    const [asAdmin, asCounsellor, asManager, asShy, asNoReports, asNone, asPartner, asStranger] = await Promise.all([admin, counsellor, manager, shy, noReports, none, partnerUser, stranger].map(load));
    const within = <T>(user: any, run: () => Promise<T>) => as({ id: user.id, tenantId: user.tenantId, roleId: user.roleId }, run);
    const month = { from: dayOf(29), to: dayOf(0) };
    const results = (user: any, more: Record<string, string> = {}) => within(user, () => portalResults(user, new URLSearchParams({ portalId: main, ...month, ...more })));
    const at = (found: PortalResults, title: string) => found.points.find((point) => point.title === title || point.kind === title);

    // --- The numbers ---
    const all = await results(asAdmin);
    same(all.totals, { visits: 49, signedUp: 7, signedUpStarted: 6, started: 9, sent: 2, paid: 1, unfinished: 6 }, "visits, sign-ups, started, sent in, paid and not finished");
    same(all.bars.map((bar) => [bar.key, bar.title, bar.count]), [["STARTED", null, 9], ["STEP", "About you", 8], ["STEP", "School", 5], ["STEP", "Work", 4], ["STEP", "Papers", 3], ["COMPLETE", null, 3], ["SENT", null, 2], ["PAID", null, 1]], "the way through, step by step");
    const point = (title: string) => { const { came, passed, waiting, idleDays } = at(all, title)!; return [came, passed, waiting, idleDays === null ? null : Math.round(idleDays)]; };
    const idle = (days: number) => Math.round((Date.now() - noon(days).getTime()) / 86_400_000);
    same([point("FEE_FIRST"), point("School")], [[null, null, 1, idle(5)], [8, 5, 2, Math.round((Date.now() - noon(3).getTime()) / 86_400_000)]], "who waits where, and how long");
    same([point("Work").slice(0, 3), point("Papers").slice(0, 3)], [[1, 0, 1], [4, 3, 1]], "a step only some get, and only the new form has, counts for those");
    same([point("PAY").slice(0, 3), point("PAY_AFTER").slice(0, 3)], [[null, null, 1], [2, 1, 1]], "waiting for the payment before and after it is sent in");
    same(all.forms, [{ id: "apply", name: "Application 2027" }], "the form by its newest name");
    const statuses = (await q(`select count(*)::int as n, count(*) filter (where "submittedAt" is not null)::int as sent from "PortalSubmission" where "portalId" = $1 and not "isTest" and "createdAt" >= now() - interval '40 days'`, [main])).rows[0];
    same([all.totals.started, all.totals.sent], [statuses.n, statuses.sent], "the same as the submissions themselves");

    // --- Day by day ---
    const day = (ago: number) => all.days.find((row) => row.day === dayOf(ago))!;
    same([all.days.length, day(5).started, day(3).sent, day(2).paid, day(0).sent], [30, 9, 2, 1, 0], "each day what happened on it; something sent in again counts on its first day");
    same([day(6).open, day(5).open, day(4).open, day(3).open, day(0).open], [1, 10, 9, 7, 7], "open at the end of each day, with what was open before");

    // --- Narrowed ---
    const totals = async (more: Record<string, string>) => { const found = (await results(asAdmin, more)).totals; return [found.visits, found.signedUp, found.started, found.sent]; };
    same(await totals({ programme: mba }), [null, null, 2, 0], "one programme: visits and sign-ups aren't known for it");
    same(await totals({ came: `partner:${partner}` }), [null, 1, 2, 0], "through a partner: by the partner's link, and entered by the partner");
    same(await totals({ came: "source:google" }), [null, 1, 1, 0], "from a campaign");
    same(await totals({ came: "own" }), [null, 5, 6, 2], "on their own");
    same(all.ways.map((way) => way.label), ["On their own", "Partner: Bright Futures", "Campaign source: google"], "the ways to choose from");
    same(await totals({ form: "no-such-form" }), [null, null, 0, 0], "an unknown form has nothing");
    same(await totals({ from: dayOf(70), to: dayOf(50) }), [500, 1, 1, 0], "other dates");
    same((await results(asAdmin, { portalId: second })).totals.started, 1, "another portal has its own");
    const forever = await within(asAdmin, () => portalResults(asAdmin, new URLSearchParams({ portalId: main })));
    same([forever.totals.started, forever.dayBy], [10, "day"], "all dates");

    // --- Whose names ---
    const names = (found: PortalResults) => found.unfinished!.rows.map((row) => row.person).sort();
    check(names(all).includes("Asha Visible") && names(all).includes("Zorbina Kapoor") && all.unfinished!.total === 6, "an admin sees everybody who hasn't finished");
    for (const [user, label] of [[asCounsellor, "a counsellor"], [asManager, "full access to portals"], [asShy, "hidden names"]] as const) {
      const found = await results(user), list = await within(user, () => listSubmissions(user, new URLSearchParams({ portalId: main }))), open = list.submissions.filter((row) => ["IN_PROGRESS", "WAITING_PAYMENT", "WAITING_CONFIRM"].includes(row.status) && Date.now() - row.createdAt.getTime() < 40 * 86_400_000);
      same(found.unfinished!.rows.map((row) => row.id).sort(), open.map((row) => row.id).sort(), `${label}: those of their submissions tab`);
      same(found.totals, all.totals, `${label}: the numbers are the portal's`);
    }
    same(names(await results(asCounsellor)), ["Asha Visible"], "a counsellor: only their own lead's");
    check(!/Asha|Zorbina|Person \d|@example/.test(JSON.stringify(await results(asShy))), "a hidden name isn't anywhere in the answer");
    for (const [user, label] of [[asNone, "a role without portals"], [asPartner, "a partner's login"]] as const) await assert.rejects(results(user), label), checks++;
    await assert.rejects(within(asStranger, () => portalResults(asStranger, new URLSearchParams({ portalId: main }))), (error: any) => error.status === 404, "another workspace"); checks++;
    check(!/Admissions|Asha/.test(JSON.stringify(await within(asStranger, () => portalResults(asStranger, new URLSearchParams())))), "nor in what another workspace gets");

    // --- The ready-made report and its file ---
    same((await within(asCounsellor, () => getPortalResultsReport(asCounsellor, new URLSearchParams({ portalId: main, ...month })))).totals, all.totals, "the report has the same numbers");
    await assert.rejects(within(asNoReports, () => getPortalResultsReport(asNoReports, new URLSearchParams())), (error: any) => error.message === "REPORT_ACCESS_DENIED", "it needs reports as well"); checks++;
    same((await results(asNoReports)).totals.started, 9, "the tab doesn't");
    const file = await within(asAdmin, () => reportExportSheets(asAdmin, "portal_results", { portalId: main, ...month }, "Asia/Kolkata", "data"));
    same(file.sheets.map((sheet) => sheet.title), ["Where people stop", "By day"], "the file has the numbers");
    check(!/Asha|Zorbina/.test(JSON.stringify(file)) && JSON.stringify(file).includes("School"), "and no names");

    // --- For an AI app ---
    const forAi = await within(asAdmin, () => portalResultsForAi(asAdmin, { portalId: main }));
    same([forAi.totals, forAi.points.length], [all.totals, all.points.length], "an AI app gets the same numbers for the last 30 days");
    check(!/Asha|Zorbina|Person \d|@example|Bright Futures|google/.test(JSON.stringify(forAi)), "and nobody's name, also no partner's");
    await assert.rejects(within(asNone, () => portalResultsForAi(asNone, { portalId: main })), "nor without portals"); checks++;

    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'PORTALS'`, [tenantId]);
    const off = await load(admin);
    await assert.rejects(results(off), "the module off: no results"); checks++;
    await assert.rejects(within(off, () => getPortalResultsReport(off, new URLSearchParams())), "nor a report"); checks++;
    await q(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'PORTALS'`, [tenantId]);
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'REPORTS'`, [tenantId]);
    await assert.rejects(within(asAdmin, () => getPortalResultsReport(asAdmin, new URLSearchParams())), /FEATURE_DISABLED/, "Reports off: no report"); checks++;
    check((await results(asAdmin)).totals.started > 0, "but the portal's own tab still has its numbers");
    await q(`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'REPORTS'`, [tenantId]);

    // --- 20,000 submissions, with a real form in each ---
    const big = form("apply", "Application 2027", now.steps.map((one: any) => ({ ...one, fields: Array.from({ length: 12 }, (_, index) => ({ id: `${one.id}${index}`, key: `${one.id}${index}`, type: "text", label: `A question with some words ${index}`, help: randomUUID().repeat(3) })) })));
    await q(`insert into "PortalAccount" (id, "tenantId", "portalId", name, email, "emailVerifiedAt", "createdAt", source) select 'acc-' || $3 || n, $1, $2, 'Many', $3 || n || '@example.invalid', now(), now() - (n % 60) * interval '1 day', case when n % 3 = 0 then '{"campaign": {"utm_source": "google"}}'::jsonb else '{}' end from generate_series(1, 20000) n`, [tenantId, main, tenantId.slice(0, 8)]);
    // Counted before rows that point to them: with old figures ("no rows") each of the many new rows may read the whole table, for minutes.
    await counted("PortalAccount");
    await q(`insert into "PortalSubmission" (id, "tenantId", "portalId", "accountId", number, "packKey", "formId", "versionId", form, subject, answers, "lastStep", status, "submittedAt", "createdAt", "updatedAt")
      select 'sub-' || $3 || n, $1, $2, 'acc-' || $3 || n, 1000 + n, 'education', 'apply', $4, $5, jsonb_build_object('programId', $6::text), jsonb_build_object('works', case when n % 2 = 0 then 'yes' else 'no' end), (array[null, 'about', 'school', 'work', 'papers'])[1 + n % 5],
        case when n % 5 = 4 then 'SUBMITTED' else 'IN_PROGRESS' end, case when n % 5 = 4 then now() - (n % 60) * interval '1 day' end, now() - (n % 60) * interval '1 day', now() - (n % 60) * interval '1 day' from generate_series(1, 20000) n`, [tenantId, main, tenantId.slice(0, 8), v2, JSON.stringify(big), mba]);
    await counted("PortalAccount", "PortalSubmission");
    await q(`insert into "PortalSubmissionEvent" (id, "tenantId", "submissionId", kind, "actorKind", "createdAt") select gen_random_uuid()::text, "tenantId", id, kind, 'PERSON', "createdAt" from "PortalSubmission" cross join (values ('STARTED'), ('SUBMITTED')) k (kind) where "tenantId" = $1 and number > 1000`, [tenantId]);
    await q(`insert into "PortalCharge" (id, "tenantId", "portalId", "submissionId", "accountId", "isTest", "feeId", kind, name, currency, "amountMinor", "payableMinor", status) select gen_random_uuid()::text, "tenantId", "portalId", id, "accountId", false, $2, 'APPLICATION', 'Application fee', 'INR', 100, 100, 'DUE' from "PortalSubmission" where "tenantId" = $1 and number > 1000 and status = 'SUBMITTED'`, [tenantId, feeId]);
    // Without this the database still takes these two for empty, and may choose an index that reads every fee for each submission.
    await counted("PortalSubmissionEvent", "PortalCharge");
    const times: string[] = [];
    for (const [label, user, more] of [["60 days", asAdmin, { from: dayOf(70), to: dayOf(0) }], ["a month, a counsellor", asCounsellor, {}], ["one programme from a campaign", asAdmin, { programme: mba, came: "source:google" }]] as const) {
      await results(user, more);
      const started = Date.now(), found = await results(user, more), took = Date.now() - started;
      times.push(`${label} ${took} ms`);
      check(found.totals.started > 2000 && took < 1000, `${label}: ${took} ms`);
    }
    // What is read once for each submission must come from an index. With isolation on, statements take another way than pool.query, so it is off for this one reading.
    const isolation = process.env.ENFORCE_TENANT_RLS;
    process.env.ENFORCE_TENANT_RLS = "false";
    const statements: Array<[string, any[]]> = [], original = pool.query.bind(pool);
    (pool as any).query = (sql: any, values?: any, ...rest: any[]) => { statements.push([String(sql?.text ?? sql), values ?? sql?.values ?? []]); return (original as any)(sql, values, ...rest); };
    try { await within(asAdmin, () => portalResults(asAdmin, new URLSearchParams({ portalId: main, from: dayOf(70), to: dayOf(0) }))); } finally { (pool as any).query = original; if (isolation === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = isolation; }
    const repeated: string[] = [];
    const walk = (node: any) => { if (node["Node Type"] === "Seq Scan" && node["Actual Loops"] > 50 && node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0) > 200) repeated.push(`${node["Relation Name"]} x ${node["Actual Loops"]}`); (node.Plans ?? []).forEach(walk); };
    const read = statements.filter(([sql]) => /^\s*(select|with)/i.test(sql) && sql.includes('"PortalSubmission"'));
    check(read.length >= 5, `the statements were seen (${read.length})`);
    for (const [sql, values] of read) walk((await original(`explain (analyze, format json) ${sql}`, values)).rows[0]["QUERY PLAN"][0].Plan);
    same(repeated, [], "no table is read from end to end for every submission");
    console.log(`portal-results-smoke: ${checks} checks passed (${times.join(", ")})`);
  } finally {
    // Deleting thousands of accounts looks each one up again: without fresh statistics now and then from end to end.
    await counted("PortalAccount", "PortalSubmission", "PortalCharge").catch(() => undefined);
    for (const table of ["PortalCharge", "PortalFee", "PortalSubmissionEvent", "PortalSubmission", "PortalAccount", "PortalDailyCount", "PortalVersion", "Portal", "Program", "University", "ProductCatalog", "PartnerProfile", "TenantConfig"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [make.tenants]);
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
