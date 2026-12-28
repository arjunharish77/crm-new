/**
 * Local-only real-database check of four groups of AI-app tools (28 Dec 2026, docs/crm/modules/mcp.md):
 * targets, marketing results, course advice and the set-up check. It uses them as an AI app does, and tries
 * what must not work: other people's targets, hidden fields, partners, another workspace, an agent that asks
 * for more than it was given. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-insight-additions-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getActingUserById } from "../src/lib/server/acting-user";
import { getTenantTimeZone } from "../src/lib/server/date-format";
import { createAgent } from "../src/lib/server/mcp/agents";
import { checkTargets } from "../src/lib/server/mcp/targets";
import { getFunnelBySourceCampaignReportForTenant } from "../src/lib/server/inbuilt-reports";
import { getMoreReportForTenant } from "../src/lib/server/reports/more";
import { getCallReportSettings } from "../src/lib/server/call-report-settings";
import { loadMoreEnv, ReportSql } from "../src/lib/server/reports/more/env";
import { targetResults } from "../src/lib/server/targets/progress";
import { workspaceDay } from "../src/lib/server/reports/period";
import { refreshTarget } from "../src/lib/server/targets/refresh";
import { createTarget, setNumbers } from "../src/lib/server/targets/store";
import { periodStart } from "../src/lib/targets";
import { as, connect, localPool, mcpFixtures, rpc, tool, type Person } from "./lib/mcp-smoke";

const NOT_THERE = "Not found, or this account can't open it.";
const NOT_FOR_YOU = "This tool isn't available to this account.";
const PHONE = "+919833344455";
const EMAIL = "asha.insight@smoke.invalid";
const PRIVATE = /98333\s?44455|asha\.insight|staff\.desk/;
const TOOLS = ["check_targets", "find_target_gap", "marketing_results", "find_courses_for_student", "check_setup"];

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const add = async (table: string, row: Record<string, unknown>) => {
    const full: Record<string, unknown> = { id: randomUUID(), ...row };
    const columns = Object.keys(full);
    await q(`insert into "${table}" (${columns.map((column) => `"${column}"`).join(", ")}) values (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(full));
    return full.id as string;
  };
  try {
    const [tenantId, other] = [await make.workspace("MCP smoke insight additions"), await make.workspace("MCP smoke insight additions other")];
    for (const tenant of [tenantId, other]) for (const key of ["OPPORTUNITIES", "MARKETING", "REPORTS", "PRODUCT_CATALOG", "SERVICE_DESK", "JOURNEY_ORCHESTRATION", "AUTOMATIONS"]) {
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, 'ENABLED') on conflict ("tenantId", "moduleKey") do update set status = 'ENABLED'`, [randomUUID(), tenant, key]);
      await q(`update "StageDefinition" set "isWon" = true where "tenantId" = $1 and "isClosed"`, [tenant]);
    }
    const [admin, stranger] = [await make.admin(tenantId), await make.admin(other)];
    const manager = await make.person(tenantId, "manager", { recordAccess: "OWN" });
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const colleague = await make.person(tenantId, "colleague", { recordAccess: "OWN" });
    const closed = await make.person(tenantId, "closed", { recordAccess: "ALL" });
    const noReports = await make.person(tenantId, "noreports", { recordAccess: "ALL", modules: { reports: "none", opportunities: "none" } });
    const partner = await make.person(tenantId, "partner", { recordAccess: "OWN", isPartnerRole: true });
    await q(`update "User" set "managerId" = $2 where id = $1`, [rep.id, manager.id]);
    const north = await add("Team", { tenantId, name: "North" });
    await q(`update "User" set "teamId" = $2 where id = any($1)`, [[rep.id, colleague.id], north]);
    const template = await add("PermissionTemplate", { tenantId, name: "Hides", permissions: JSON.stringify({ fieldPermissions: { lead: { source: "hidden", campaign: "hidden" }, opportunity: { amount: "hidden" } } }), updatedAt: new Date() });
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [closed.id, template]);
    await make.open(admin, [admin, manager, rep, colleague, closed, noReports, partner], "READ", {});
    await make.open(stranger, [stranger], "READ", {});
    const pass = Object.fromEntries(await Promise.all(Object.entries({ admin, manager, rep, colleague, closed, noReports, stranger }).map(async ([name, who]) => [name, (await connect(who)).pass]))) as Record<string, string>;
    const names = async (key: string) => ((await rpc(key, "tools/list")).json.result.tools as Array<{ name: string }>).map((entry) => entry.name).filter((name) => TOOLS.includes(name));
    const works = async (key: string, name: string, args: Record<string, unknown> = {}) => {
      const answer = await tool(key, name, args);
      check(answer.ok, `${name} ${JSON.stringify(args)} works: ${answer.text.slice(0, 500)} ${answer.status}`);
      check(!PRIVATE.test(answer.raw), `${name}: no contact details`);
      return answer.data;
    };
    const refuses = async (key: string, name: string, args: Record<string, unknown>, words: RegExp | string, label: string) => {
      const answer = await tool(key, name, args);
      check(!answer.ok && (typeof words === "string" ? answer.text === words : words.test(answer.text)), `${label}: ${answer.text.slice(0, 500)} ${answer.status}`);
    };

    // --- Records: two wins of the rep, one of the colleague, and open ones of both ---
    const lead = (owner: Person, name: string, source: string) => make.lead(owner, name, PHONE, EMAIL, { source, status: "NEW" });
    const [asha, bina, chitra] = [await lead(rep, "Asha", "Website"), await lead(rep, "Bina", "Referral"), await lead(colleague, "Chitra Zorbname", "Website")];
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000);
    // Won today, so it is in this month and this week whatever the day.
    const won = async (owner: Person, leadId: string, title: string, amount: number) => { const id = await make.opportunity(owner, leadId, title, { stage: 0, amount }); await q(`update "Opportunity" set "createdAt" = $2 where id = $1`, [id, ago(20)]); await q(`update "Opportunity" set "stageId" = $2 where id = $1`, [id, make.of(owner.tenantId).stages[1]]); await q(`update "Opportunity" set "closedAt" = now() where id = $1`, [id]); return id; };
    const [first, second, theirs] = [await won(rep, asha, "MBA Asha", 50_000), await won(rep, bina, "BBA Bina", 70_000), await won(colleague, chitra, "MBA Zorbdeal", 90_000)];
    const [open1, open2, openTheirs] = [await make.opportunity(rep, asha, "MCA Asha", { amount: 30_000 }), await make.opportunity(rep, bina, `Diploma, call ${PHONE}`, { amount: 60_000 }), await make.opportunity(colleague, chitra, "Zorbopen", { amount: 80_000 })];
    await q(`update "Opportunity" set "createdAt" = $2 where id = any($1)`, [[open1, open2, openTheirs], ago(10)]);
    // The smaller one is newer, so newest first isn't the order by amount.
    await q(`update "Opportunity" set "createdAt" = $2 where id = $1`, [open1, ago(9)]);

    // --- Who is offered what ---
    check((await names(pass.admin)).length === 5, "an admin has them all");
    check((await names(pass.manager)).join() === TOOLS.slice(0, 4).join(), `a manager has all but the set-up check: ${await names(pass.manager)}`);
    check((await names(pass.rep)).join() === "check_targets,find_target_gap,find_courses_for_student", "a counsellor has no marketing results and no set-up check");
    check((await names(pass.noReports)).join() === "check_targets,find_courses_for_student", "a role without reports and opportunities has neither");
    for (const [key, name, args] of [[pass.rep, "marketing_results", { by: "source" }], [pass.rep, "check_setup", {}], [pass.manager, "check_setup", {}], [pass.noReports, "marketing_results", { by: "source" }], [pass.noReports, "find_target_gap", { target: "x" }]] as const) await refuses(key, name, args, NOT_FOR_YOU, `${name} is closed`);
    await assert.rejects(() => connect(partner), /This account can't be used with AI apps/, "a partner can't connect"); checks++;

    // --- Targets ---
    const adminUser = (await as(admin, () => getActingUserById(admin.id))) as any;
    const month = periodStart(workspaceDay(new Date(), await getTenantTimeZone(tenantId)), "MONTH");
    const target = async (name: string, definition: unknown, amount: number) => as(admin, async () => {
      const made = await createTarget(adminUser, { name, weekly: false, monthly: true, startsOn: month, definition });
      await setNumbers(adminUser, made.id, [{ periodType: "MONTH", scope: "EVERYONE", repeats: true, periodStart: month, amount }]);
      await refreshTarget(tenantId, made.id);
      return made.id;
    });
    const wins = await target("Admissions", { kind: "READY", metric: "OPPORTUNITIES_WON" }, 5);
    const value = await target("Fees won", { kind: "READY", metric: "WON_VALUE" }, 200_000);
    const calls = await target("Calls", { kind: "READY", metric: "CALLS_MADE" }, 100);
    const peopleOf = (answer: any, id: string) => (answer.targets.find((item: any) => item.id === id)?.people ?? []) as any[];
    const own = await works(pass.rep, "check_targets", { person: "me", period: "MONTH" });
    const [mine] = peopleOf(own, wins);
    check(own.targets.length === 3 && mine.id === rep.id && mine.you === true && mine.result === 2 && mine.toReach === 5 && mine.stillMissing === 3 && mine.reachedPercent === 40, `the rep's own: ${JSON.stringify(mine)}`);
    const shownTarget = own.targets.find((item: any) => item.id === wins);
    check(mine.standing === (shownTarget.periodPassedPercent > 40 ? "behind" : "on pace") && /not a forecast/.test(own.howToRead), "against the days that have passed");
    check(shownTarget.url.endsWith(`/dashboard/targets/${wins}?period=MONTH&start=${month}`), `a link that works: ${shownTarget.url}`);
    const repSees = JSON.stringify(await works(pass.rep, "check_targets"));
    check(!repSees.includes(colleague.id) && !repSees.includes("Smoke colleague") && !repSees.includes("North\",\"result"), "a counsellor sees nobody else, nor the team's number");
    const team = await works(pass.manager, "check_targets", { target: wins });
    check(peopleOf(team, wins).map((row) => row.id).sort().join() === [manager.id, rep.id].sort().join(), "a manager sees themselves and their people");
    const every = await works(pass.admin, "check_targets", { target: wins, team: north });
    check(peopleOf(every, wins).length === 2 && every.targets[0].teams[0].result === 3, "an admin sees the team and its people");
    check((await works(pass.admin, "check_targets", { target: wins, show: "REACHED" })).targets[0].people === undefined, "nobody has reached it");
    for (const args of [{ person: colleague.id }, { person: randomUUID() }, { target: randomUUID() }]) check((await works(pass.rep, "check_targets", args)).targets.length === 0, "someone else and nobody read the same");
    check((await works(pass.stranger, "check_targets")).targets.length === 0 && (await works(pass.stranger, "check_targets", { target: wins })).targets.length === 0, "another workspace sees none");

    const gap = await works(pass.rep, "find_target_gap", { target: wins });
    check(gap.person.stillMissing === 3 && gap.openOpportunities.total === 2 && gap.openOpportunities.list.every((item: any) => [open1, open2].includes(item.id)), `the rep's open ones: ${JSON.stringify(gap)}`);
    const money = await works(pass.rep, "find_target_gap", { target: value, person: "me" });
    check(money.person.stillMissing === 80_000 && money.openOpportunities.amountOnThisPage === 90_000 && money.openOpportunities.list[0].id === open2, "by amount for a target of money");
    check(/doesn't count opportunities/.test((await works(pass.rep, "find_target_gap", { target: calls })).note), "calls aren't closed by opportunities");
    check((await works(pass.manager, "find_target_gap", { target: wins, person: rep.id })).openOpportunities.total === 2, "a manager looks at one of their people");
    const wholeTeam = await works(pass.admin, "find_target_gap", { target: wins, team: north });
    check(wholeTeam.team.stillMissing === 7 && wholeTeam.openOpportunities.total === 3, `a team: ${JSON.stringify(wholeTeam.team)}`);
    for (const args of [{ target: wins, person: colleague.id }, { target: wins, person: randomUUID() }, { target: wins, team: north }, { target: randomUUID() }]) await refuses(pass.rep, "find_target_gap", args, NOT_THERE, "someone else's, or nobody's");
    await refuses(pass.stranger, "find_target_gap", { target: wins }, NOT_THERE, "another workspace's target");
    await refuses(pass.rep, "find_target_gap", { target: wins, person: "me", team: north }, /not both/, "a person or a team");
    const noAmount = await works(pass.closed, "find_target_gap", { target: value, person: rep.id });
    check(noAmount.openOpportunities.total === 2 && !("amountOnThisPage" in noAmount.openOpportunities) && noAmount.openOpportunities.list.every((item: any) => item.amount === undefined || item.amount === null), "a hidden amount isn't there, nor its sum");
    check(noAmount.openOpportunities.sortedBy === "date created, newest first" && money.openOpportunities.sortedBy === "amount, highest first" && gap.openOpportunities.sortedBy === "expected closing date, soonest first", `the order that was used: ${noAmount.openOpportunities.sortedBy}`);
    const created = noAmount.openOpportunities.list.map((item: any) => item.createdAt);
    check(created.length === 2 && created.join() === [...created].sort().reverse().join(), "and it is that order");
    const partnerUser = (await as(partner, () => getActingUserById(partner.id))) as any;
    await assert.rejects(() => as(partner, () => checkTargets({ kind: "PERSON", tenantId, user: partnerUser, showContacts: false } as any, partnerUser, { show: "ALL" })), /FORBIDDEN/, "the server refuses a partner too"); checks++;

    // --- Marketing results ---
    const messages: Array<[string, string, string]> = [["LEAD", asha, "Fee offer"], ["LEAD", bina, "Fee offer"], ["OPPORTUNITY", first, "Fee offer"], ["LEAD", chitra, "Welcome"]];
    const templates: Record<string, string[]> = {};
    // A changed template is a new row with the same name.
    for (const [name, versions] of [["Fee offer", 2], ["Welcome", 1], ["Too late", 1]] as const) for (let version = 1; version <= versions; version++) (templates[name] ??= []).push(await add("CommunicationTemplate", { tenantId, channel: "EMAIL", name, body: `Write to ${EMAIL}`, version }));
    const campaign = await add("MarketingCampaign", { tenantId, name: "Autumn mail", channel: "EMAIL", status: "COMPLETED" });
    let turn = 0;
    for (const [entityType, entityId, name] of messages) {
      const outboxId = await add("CommunicationOutbox", { tenantId, channel: "EMAIL", recipient: EMAIL, body: "x", status: "SENT", sentAt: ago(15), entityType, entityId, templateId: templates[name][turn++ % templates[name].length] });
      if (entityId === chitra) await add("MarketingCampaignRecipient", { tenantId, campaignId: campaign, entityType, entityId, recipient: EMAIL, status: "QUEUED", outboxId });
    }
    for (const [sentAt, status] of [[new Date(Date.now() + 60_000), "SENT"], [ago(200), "SENT"], [null, "FAILED"]] as const) await add("CommunicationOutbox", { tenantId, channel: "EMAIL", recipient: EMAIL, body: "x", status, sentAt, entityType: "OPPORTUNITY", entityId: first, templateId: templates["Too late"][0] });
    const cells = (table: any) => (table.rows as any[][]).map((row) => Object.fromEntries((table.columns as string[]).map((column, index) => [column, row[index]])));

    const bySource = await works(pass.admin, "marketing_results", { by: "source" });
    const report = await as(admin, () => getFunnelBySourceCampaignReportForTenant(adminUser, { from: bySource.from, to: bySource.to, ownerIds: null, teamId: null }));
    const sources = cells(bySource.results);
    check(sources.map((row) => `${row.Source}:${row.Admissions}`).join() === "Website:2,Referral:1" && sources.reduce((sum, row) => sum + row["Value won"], 0) === report.totals.wonValue && report.totals.wonValue === 210_000, `by source, as the report: ${JSON.stringify(sources)}`);
    check(/Only 3/.test(bySource.notes.join(" ")), "few admissions, and it says so");
    const byCampaign = await works(pass.admin, "marketing_results", { by: "campaign" });
    const influence = await as(admin, () => getMoreReportForTenant(adminUser, "campaign_influence", { from: byCampaign.from, to: byCampaign.to, ownerIds: null, teamId: null }));
    const [mail] = cells(byCampaign.campaignsSent.results);
    check(mail.Campaign === "Autumn mail" && mail.Admissions === influence.campaigns[0].won && mail.Admissions === 1 && /not proof/.test(byCampaign.campaignsSent.credit), `by campaign, as the report: ${JSON.stringify(mail)}`);
    const byTemplate = await works(pass.admin, "marketing_results", { by: "template" });
    const used = cells(byTemplate.results);
    check(used.map((row) => `${row.Template}:${row.Admissions}:${row["Value won"]}:${row["Opportunities reached"]}`).join() === "Fee offer:2:120000:4,Welcome:1:90000:2", `by template, versions together, each opportunity once, none sent too late or too early: ${JSON.stringify(used)}`);
    check(byTemplate.admissionsInAll === 3 && byTemplate.admissionsReachedByAnyTemplate === 3 && /not proof/.test(byTemplate.credit), "how the credit is given");
    const ofRep = cells((await works(pass.manager, "marketing_results", { by: "source" })).results);
    check(ofRep.reduce((sum, row) => sum + row.Admissions, 0) === 2 && ofRep.every((row) => row["Value won"] < 90_000), "a manager's own people only");
    await refuses(pass.manager, "marketing_results", { by: "template" }, /only to workspace admins/, "template names are for those who may see templates");
    await refuses(pass.closed, "marketing_results", { by: "source" }, /can't see where leads come from/, "a hidden source");
    const noMoney = await works(pass.closed, "marketing_results", { by: "campaign" });
    check(!JSON.stringify(noMoney).includes("Value won") && !JSON.stringify(noMoney).includes("90000"), "a hidden amount is no column");
    await add("FieldDefinition", { tenantId, objectId: make.of(tenantId).objects.lead, key: "campaign", label: "Campaign", type: "TEXT", isCustom: true, isActive: true, updatedAt: new Date() }).then((fieldDefinitionId) => add("CustomFieldValue", { tenantId, fieldDefinitionId, recordId: asha, objectType: "LEAD", valueString: "Zorbsecret", updatedAt: new Date() }));
    check(JSON.stringify(await works(pass.admin, "marketing_results", { by: "campaign" })).includes("Zorbsecret"), "the campaign a lead carries");
    check(!JSON.stringify(await works(pass.closed, "marketing_results", { by: "campaign" })).includes("Zorbsecret"), "not where that field is hidden");
    // The CRM's own report too, on screen and through an AI app.
    const ownReport = async (key: string) => JSON.stringify(await works(key, "run_report", { report: "funnel_conversion_by_source_campaign" }));
    check((await ownReport(pass.admin)).includes("Zorbsecret") && !(await ownReport(pass.closed)).includes("Zorbsecret"), "the report by source and campaign follows the hidden field");
    await q(`update "PermissionTemplate" set permissions = $2 where id = $1`, [template, JSON.stringify({ fieldPermissions: { opportunity: { stageId: "hidden" } } })]);
    for (const by of ["source", "campaign", "template"]) await refuses(pass.closed, "marketing_results", { by }, /can't see the stage/, "without the stage nothing is won");
    check(/can't see some fields/.test((await works(pass.closed, "find_target_gap", { target: wins, person: rep.id })).note), "nor is there a list of open ones");
    check(!JSON.stringify(await works(pass.stranger, "marketing_results", { by: "source" })).includes("Website"), "another workspace sees none");
    await refuses(pass.admin, "marketing_results", { by: "source", from: "2026-12-02", to: "2026-12-01" }, /must not be after/, "dates the wrong way round");

    // --- Many results and many emails, in the other workspace ---
    const strangerUser = (await as(stranger, () => getActingUserById(stranger.id))) as any;
    const thisMonth = periodStart(workspaceDay(new Date(), await getTenantTimeZone(other)), "MONTH");
    // 2,100 people with one target each: the larger the result, the further behind. Two more targets, one of them deleted.
    const crowd = async (name: string, deleted: boolean, value: string, goal: string, count: number) => {
      const id = (await as(stranger, () => createTarget(strangerUser, { name, weekly: false, monthly: true, startsOn: thisMonth, definition: { kind: "READY", metric: "OPPORTUNITIES_WON" } }))).id as string;
      await q(`delete from "TargetResult" where "targetId" = $1`, [id]);
      await q(`insert into "TargetPeriod" ("tenantId", "targetId", "periodType", "periodStart") values ($1, $2, 'MONTH', $3) on conflict do nothing`, [other, id, thisMonth]);
      await q(`insert into "TargetResult" ("tenantId", "targetId", "periodType", "periodStart", "subjectType", "subjectId", value, goal) select $1, $2, 'MONTH', $3::date, 'PERSON', $4 || i, ${value}, ${goal} from generate_series(1, $5::int) i`, [other, id, thisMonth, `${name}-`, count]);
      if (deleted) await q(`update "Target" set "archivedAt" = now() where id = $1`, [id]);
      return id;
    };
    const big = await crowd("Zorbcrowd", false, "1000 + i", "(1000 + i) * i", 2_100);
    await crowd("Zorbdeleted", true, "0", "10", 50);
    const small = await crowd("Zorbsmall", false, "0", "10", 1);
    const crowded = await works(pass.stranger, "check_targets", { period: "MONTH", show: "ALL" });
    const listed = peopleOf(crowded, big);
    check(crowded.targets[0].id === small && listed.length === 40 && listed[0].id === "Zorbcrowd-2100" && listed.every((row, index) => row.id === `Zorbcrowd-${2_100 - index}`), `the furthest behind are read first, also with the highest results: ${JSON.stringify(listed.slice(0, 2))}`);
    check(/furthest behind are shown; the ones who are further along are missing/.test(crowded.note) && /more results than were read/.test(crowded.note) && /summary of people is left out/.test(crowded.note), `and it says which end is missing: ${crowded.note}`);
    check(crowded.targets.every((item: any) => !item.peopleSummary) && !JSON.stringify(crowded).includes("Zorbdeleted"), "no count of people that would be wrong, no deleted target");
    const atTop = await works(pass.stranger, "check_targets", { period: "MONTH", target: big, show: "REACHED" });
    check(peopleOf(atTop, big).map((row) => row.id).join() === "Zorbcrowd-1" && !/list was cut/.test(atTop.note), `whoever reached it is found among 2,100, and nobody is missing: ${atTop.note}`);
    const screenRows = await as(stranger, () => targetResults(strangerUser, { targetId: big, type: "MONTH", start: thisMonth }, 3));
    check(screenRows.map((row) => row.value).join() === "3100,3099,3098,3097", "the screens keep their order, highest result first");

    // The answer by template against the query it had first, which read every email that was ever sent.
    const leadIds = Array.from({ length: 40 }, () => randomUUID());
    const o = make.of(other);
    for (const [index, id] of leadIds.entries()) await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", status, source, "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, 'NEW', 'Zorbsource', $6, now())`, [id, other, o.objects.lead, `Many ${index}`, stranger.id, ago(200)]);
    const versions4 = await Promise.all([["Many A", 1], ["Many A", 2], ["Many B", 1], ["Many C", 1]].map(([name, version]) => add("CommunicationTemplate", { tenantId: other, channel: "EMAIL", name, body: "x", version })));
    const smsTemplate = await add("CommunicationTemplate", { tenantId: other, channel: "SMS", name: "Many SMS", body: "x", version: 1 });
    for (let index = 0; index < 90; index++) {
      const id = randomUUID();
      const createdAt = ago(1 + (index * 7) % 85);
      const isClosed = index % 3 !== 0;
      await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, "ownerId", amount, "createdAt", "closedAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Many', $7, $8, $9, $10, now())`,
        [id, other, o.objects.opportunity, leadIds[index % 40], o.opportunityType, o.stages[isClosed ? 1 : 0], stranger.id, index % 5 ? 1_000 + index : null, createdAt, isClosed ? new Date(createdAt.getTime() + (index % 20) * 3_600_000) : null]);
      // On the edge, a moment over it, and all through the year; in every spelling the CRM has stored.
      const sent = [new Date(createdAt.getTime() - 90 * 86_400_000), new Date(createdAt.getTime() - 90 * 86_400_000 - 1), new Date(createdAt.getTime() + (index % 20) * 3_600_000), ago((index * 11) % 300)];
      for (const [turn, sentAt] of sent.entries()) {
        // Two of the four each, and a fifth of the leads get none.
        if (index % 40 >= 32 || (turn !== index % 4 && turn !== (index + 1) % 4)) continue;
        const onLead = (index + turn) % 2 === 0;
        await add("CommunicationOutbox", { tenantId: other, channel: turn === 3 && index % 9 === 0 ? "SMS" : "EMAIL", recipient: "x@smoke.invalid", body: "x", status: "SENT", sentAt, entityType: (onLead ? ["LEAD", "Lead", "lead"] : ["OPPORTUNITY", "Opportunity", "opportunity"])[index % 3], entityId: onLead ? leadIds[index % 40] : id, templateId: turn === 3 && index % 9 === 0 ? smsTemplate : versions4[(index + turn) % 4] });
      }
    }
    const many = await works(pass.stranger, "marketing_results", { by: "template" });
    const firstWay = await as(stranger, async () => {
      const env = await loadMoreEnv(strangerUser, "campaign_influence", { from: many.from, to: many.to, ownerIds: null, teamId: null }, new Date());
      const sql = new ReportSql(env);
      // Word for word the query this tool had first.
      const scoped = await sql.records("opportunity", `id, "leadId", "opportunityTypeId", "stageId", amount, "createdAt", "closedAt"`, env.filters);
      const [amount, tenant, days] = [await sql.amount("deal"), sql.bind(env.tenantId), sql.bind((await getCallReportSettings(other)).campaignDays, "int")];
      const inTime = `sent.at >= deals."createdAt" - make_interval(days => ${days}) and sent.at < coalesce(deals."closedAt", 'infinity'::timestamptz)`;
      return sql.run<any>(`with deals as materialized (
          select deal.id, deal."leadId", deal."createdAt", deal."closedAt", ${amount} as amount,
                 coalesce(stage."isWon", false) as won, coalesce(stage."isClosed" and not stage."isWon", false) as lost, not coalesce(stage."isClosed" or stage."isWon", false) as open
          from (${scoped}) deal left join "StageDefinition" stage on stage.id = deal."stageId"
        ), sent as materialized (
          select upper(message."entityType") as kind, message."entityId" as record, template.name as template, message."sentAt" as at
          from "CommunicationOutbox" message join "CommunicationTemplate" template on template."tenantId" = message."tenantId" and template.id = message."templateId"
          where message."tenantId" = ${tenant} and message.channel = 'EMAIL' and message."sentAt" is not null and message."entityId" is not null
        ), reached as (
          select deals.id, deals.amount, deals.won, deals.lost, deals.open, sent.template from deals join sent on sent.kind = 'LEAD' and sent.record = deals."leadId" where ${inTime}
          union
          select deals.id, deals.amount, deals.won, deals.lost, deals.open, sent.template from deals join sent on sent.kind = 'OPPORTUNITY' and sent.record = deals.id where ${inTime}
        ) select template as name, count(*)::int as n, count(*) filter (where won)::int as won, count(*) filter (where lost)::int as lost, count(*) filter (where open)::int as open,
                 coalesce(sum(amount) filter (where won), 0)::float8 as value,
                 (select count(*)::int from deals where won) as "allWon", (select count(distinct id)::int from reached where won) as "reachedWon" from reached group by template`);
    });
    const lines = (rows: any[]) => rows.map((row) => row.join(":")).sort().join(" | ");
    const [answered, counted] = [lines(cells(many.results).map((row) => [row.Template, row["Opportunities reached"], row.Admissions, row.Lost, row["Still open"], row["Value won"]])), lines(firstWay.map((row) => [row.name, row.n, row.won, row.lost, row.open, row.value]))];
    check(firstWay.length === 3 && firstWay.every((row) => row.won > 3 && row.open > 3) && answered === counted && many.admissionsInAll === firstWay[0].allWon && many.admissionsReachedByAnyTemplate === firstWay[0].reachedWon && many.admissionsInAll > many.admissionsReachedByAnyTemplate, `the same numbers as the first query: ${answered} / ${counted} / ${many.admissionsInAll} ${many.admissionsReachedByAnyTemplate}`);
    const nobody = await works(pass.stranger, "marketing_results", { by: "template", from: "2020-01-01", to: "2020-01-31" });
    check(nobody.admissionsInAll === 0 && nobody.admissionsReachedByAnyTemplate === 0 && !nobody.results.rows?.length, "and nothing where there is nothing");

    // --- Course advice ---
    const catalogue = async (tenant: string, label: string) => {
      const catalogId = await add("ProductCatalog", { tenantId: tenant, name: "Catalogue" });
      const universityId = await add("University", { tenantId: tenant, catalogId, name: `${label} University`, city: "Pune" });
      return (name: string, level = "UNDERGRADUATE") => add("Program", { tenantId: tenant, universityId, name, level });
    };
    const program = await catalogue(tenantId, "Green");
    const [bcom, bba, bca, mba] = [await program("BCom"), await program("BBA"), await program("BCA"), await program("MBA", "POSTGRADUATE")];
    await (await catalogue(other, "Zorbother"))("BCom Zorbother");
    const fee = (programId: string, tuitionFeeTotal: number) => add("FeePlan", { tenantId, programId, name: "Standard", tuitionFeeTotal, admissionFee: 1_000 });
    for (const [id, amount] of [[bcom, 60_000], [bba, 150_000], [mba, 70_000]] as const) await fee(id, amount);
    await fee(bca, 0);
    const rule = (programId: string, more: Record<string, unknown>) => add("EligibilityRule", { tenantId, programId, name: "Entry rule", ...more });
    await rule(bcom, { minEducationLevel: "CLASS_12", minPercentage: 45, description: "Any stream" });
    await rule(bba, { minEducationLevel: "CLASS_12" });
    await rule(mba, { minEducationLevel: "BACHELORS" });
    const article = (title: string, visibility: string, body: string, version = 1) => add("KnowledgeBaseArticle", { tenantId, title, slug: title.toLowerCase(), body, visibility, version });
    await article("Commerce entry", "EXTERNAL", `Commerce students can take BCom. Call ${PHONE}`);
    await article("Commerce discount", "INTERNAL", "Zorbstaff: up to 10% for commerce");
    const student = { education: "CLASS_12", stream: "commerce", percentage: 62, budget: { amount: 80_000 } };
    const advice = await works(pass.rep, "find_courses_for_student", { student });
    const fits = Object.fromEntries(advice.programs.map((item: any) => [item.name, item]));
    check(Object.keys(fits).join() === "BCom,BCA,BBA,MBA" && ["BCom", "BCA", "BBA", "MBA"].map((name) => fits[name].fits).join() === "yes,unknown,no,no", `what fits: ${JSON.stringify(advice.programs.map((item: any) => [item.name, item.fits]))}`);
    check(fits.BCom.fees[0].total === 61_000 && fits.BCom.budget.status === "within" && fits.BCom.fees[0].notFilledIn.join() === "application fee", "the fee as it is filled in");
    check(/no eligibility rule/.test(fits.BCA.eligibility.result) && fits.BCA.budget.status === "unknown" && fits.BBA.budget.status === "above" && /Bachelor/.test(JSON.stringify(fits.MBA.eligibility.reasons)), "unknown is said, and why the others don't fit");
    check(advice.articles.list.length === 2 && advice.articles.list.find((item: any) => item.title === "Commerce discount").forStaffOnly && advice.articles.list.find((item: any) => item.title === "Commerce entry").mayBeQuoted, "articles, and which are for staff");
    check(advice.notes.some((note: string) => /weren't checked/.test(note)), "the stream wasn't checked, and it says so");
    check((await works(pass.rep, "find_courses_for_student", { student: {}, search: "astronomy" })).total === 0, "a course the CRM doesn't have");
    check(JSON.stringify(await works(pass.stranger, "find_courses_for_student", { student })).includes("Zorbother") && !JSON.stringify(advice).includes("Zorbother"), "each workspace its own catalogue");
    await refuses(pass.stranger, "find_courses_for_student", { student, programId: bcom }, NOT_THERE, "another workspace's program");
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'SERVICE_DESK'`, [other]);

    // --- Set-up check ---
    const field = (label: string, key: string, createdAt: Date, more: Record<string, unknown> = {}) => add("FieldDefinition", { tenantId, objectId: make.of(tenantId).objects.lead, key, label, type: "TEXT", isCustom: true, isActive: true, createdAt, updatedAt: new Date(), ...more });
    await field("Old and empty", "old_empty", ago(60));
    await field("New and empty", "new_empty", ago(1));
    const filled = await field("Filled in", "filled_in", ago(60));
    await add("CustomFieldValue", { tenantId, fieldDefinitionId: filled, recordId: asha, objectType: "LEAD", valueString: "x", updatedAt: new Date() });
    await field("In a view", "in_a_view", ago(60));
    await add("CustomReport", { tenantId, name: "Smoke view", module: "LEADS", chartType: "SAVED_VIEW", isPublic: true, createdBy: admin.id, config: JSON.stringify({ tabs: [{ module: "LEADS", filters: [{ field: "customFields.in_a_view", value: "x" }] }] }), updatedAt: new Date() });
    const automation = (tenant: string, name: string) => add("AutomationV2", { tenantId: tenant, name, trigger: JSON.stringify({}), isActive: true, updatedAt: new Date() });
    const [broken, journeyRuns, elsewhere] = [await automation(tenantId, "Welcome mail"), await automation(tenantId, "Journey engine"), await automation(other, "Zorbautomation")];
    for (const [tenant, automationId] of [[tenantId, broken], [other, elsewhere]] as const) for (const status of ["FAILED", "COMPLETED"]) await add("AutomationExecution", { tenantId: tenant, automationId, status, entityType: "LEAD", entityId: asha, startedAt: ago(1), error: `Refused for ${EMAIL} token abc` });
    await add("MarketingJourney", { tenantId, automationId: journeyRuns, name: "Nurture", targetModule: "LEAD", status: "ACTIVE" });
    await add("AutomationQueue", { tenantId, automationId: journeyRuns, entityType: "LEAD", entityId: asha, status: "PENDING", runAt: ago(3), lastError: `Refused for ${EMAIL}` });
    await q(`insert into "TenantModuleHealth" ("tenantId", "moduleKey", state, issues) values ($1, 'FORMS', 'SETUP_INCOMPLETE', $2), ($1, 'PAYOUTS', 'SETUP_INCOMPLETE', $3) on conflict ("tenantId", "moduleKey") do update set state = excluded.state, issues = excluded.issues`,
      [tenantId, JSON.stringify([{ kind: "SETUP_INCOMPLETE", message: "No active form yet.", action: { label: "Create a form", href: "/dashboard/forms" }, detail: "worker.job.name" }]), JSON.stringify([{ kind: "SETUP_INCOMPLETE", message: "Zorbpayout" }])]);
    const before = (await q(`select (select count(*) from "Notification" where "tenantId" = $1)::int as told, (select max("checkedAt") from "TenantModuleHealth" where "tenantId" = $1) as looked`, [tenantId])).rows[0];
    const setup = await works(pass.admin, "check_setup");
    const text = JSON.stringify(setup);
    check(/Old and empty/.test(text) && !/New and empty|Filled in|In a view\\"/.test(text), `only the field nobody uses: ${text}`);
    check(/Welcome mail\\" failed in 1 of 2 runs/.test(text) && setup.findings.some((item: any) => item.url?.endsWith(`/dashboard/automations-v2/${broken}`)), "the automation that fails, with its link");
    check(/Nurture\\": 1 step has been waiting/.test(text) && !/Journey engine/.test(text), "the journey that is stuck, once");
    check(/No active form yet/.test(text) && !/Zorb|worker\.job|Refused|abc/.test(text), "no payouts, no error text, no other workspace");
    check(setup.findings.every((item: any) => item.what && item.why && item.fixIt && ["broken", "unfinished", "tidy"].includes(item.urgency)) && !setup.couldNotBeChecked && setup.notSwitchedOn.includes("Email senders and domains"), `every part answered: ${JSON.stringify(setup.couldNotBeChecked)} ${JSON.stringify(setup.notSwitchedOn)}`);
    const after = (await q(`select (select count(*) from "Notification" where "tenantId" = $1)::int as told, (select max("checkedAt") from "TenantModuleHealth" where "tenantId" = $1) as looked`, [tenantId])).rows[0];
    check(before.told === after.told && String(before.looked) === String(after.looked), "looking tells nobody and saves nothing");
    check((await works(pass.admin, "check_setup", { parts: ["fields"] })).findings.every((item: any) => /field/.test(item.what)), "only the part asked for");
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'JOURNEY_ORCHESTRATION'`, [tenantId]);
    check((await works(pass.admin, "check_setup", { parts: ["journeys", "automations"] })).notSwitchedOn.join() === "Marketing journeys", "a part that is off isn't a failure");

    // --- An agent gets what it was given ---
    const agent = (records: string, tools: string[]) => as(admin, () => createAgent(admin as any, { name: `Insight ${randomUUID().slice(0, 4)}`, responsibleId: admin.id, confirmerId: null, records, recordsOfId: records === "ALL" ? null : rep.id, templateId: null, tools, showContacts: false, limits: {} })) as Promise<any>;
    const { key: one } = await agent("OWN", TOOLS.slice(0, 2).concat(TOOLS[3]));
    check((await names(one)).join() === "check_targets,find_target_gap,find_courses_for_student", "only its ticked tools");
    const agentSees = await works(one, "check_targets", { target: wins });
    check(peopleOf(agentSees, wins).map((row) => row.id).join() === rep.id && !peopleOf(agentSees, wins)[0].you, "one person's targets, and nobody is \"you\"");
    await refuses(one, "check_targets", { person: "me" }, /no records of its own/, "an agent has no me");
    await refuses(one, "find_target_gap", { target: wins }, /Give the person or the team/, "nor a default person");
    await refuses(one, "find_target_gap", { target: wins, person: colleague.id }, NOT_THERE, "a colleague's target");
    check((await works(one, "find_target_gap", { target: wins, person: rep.id })).openOpportunities.total === 2, "the person it works for");
    check(!JSON.stringify(await works(one, "find_courses_for_student", { student })).includes("Zorbstaff"), "no articles for staff");
    await refuses(one, "marketing_results", { by: "source" }, NOT_FOR_YOU, "a tool that wasn't ticked");
    await assert.rejects(() => agent("ALL", ["check_setup"]), /isn't available any more/, "the set-up check can't be given to an agent"); checks++;
    const { key: all } = await agent("ALL", ["marketing_results"]);
    check(cells((await works(all, "marketing_results", { by: "source" })).results).length === 2, "marketing results for an agent with all records");
    await refuses(all, "marketing_results", { by: "template" }, /only to workspace admins/, "but no template names");

    // --- The log ---
    const log = (await q(`select row_to_json(a)::text as line from "McpActivity" a where "tenantId" = $1`, [tenantId])).rows.map((row: any) => row.line as string).join("\n");
    check(log.includes("find_courses_for_student") && !/commerce|CLASS_12|astronomy|80000|\b62\b|Asha|Welcome mail/.test(log) && !PRIVATE.test(log), "the log knows nothing about the student");
    void [second, theirs];
    console.log(`mcp-insight-additions-smoke: ${checks} checks passed`);
  } finally {
    const all = [make.tenants];
    const tables = ["CustomFieldValue", "FieldDefinition", "CustomReport", "MarketingCampaignRecipient", "CommunicationOutbox", "MarketingCampaign", "CommunicationTemplate", "AutomationQueue", "AutomationExecution", "MarketingJourney", "AutomationV2",
      "TenantModuleHealth", "KnowledgeBaseArticle", "EligibilityRule", "FeePlan", "Program", "University", "ProductCatalog", "Target", "MessagingSettings", "UserSession"];
    for (const table of tables) await q(`delete from "${table}" where "tenantId" = any($1)`, all).catch((error) => console.error(table, error.message));
    await q(`update "User" set "teamId" = null, "managerId" = null where "tenantId" = any($1)`, all);
    await q(`delete from "Team" where "tenantId" = any($1)`, all);
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
