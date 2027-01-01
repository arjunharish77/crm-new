/**
 * Local-only real-database check of who sees first calls and what they may do with them, of the settings page's rules,
 * and of what happens to first calls when leads are merged (docs/crm/FIRST_CONTACT_PLAN.md). Two temporary tenants;
 * nothing is dialled: there is no phone system, so calls are made by hand.
 * Run: tsx scripts/first-call-access-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { middayZone } from "./lib/midday-zone";
import { getPool } from "../src/lib/db/pool";
import { runInWorkspace } from "../src/lib/db/tenant-context";
import { FIRST_RULE } from "../src/lib/first-call/rules";
import { mergeRecordsForTenant } from "../src/lib/repositories/dedupe-postgres";
import { createLeadForTenant } from "../src/lib/repositories/leads-postgres";
import { doFirstCall } from "../src/lib/server/first-call/actions";
import { advanceDue } from "../src/lib/server/first-call/engine";
import { firstCallDetail, firstCallsOfLead, listFirstCalls, myOffers, waitingNow } from "../src/lib/server/first-call/list";
import { sawPerson } from "../src/lib/server/first-call/presence";
import { createRule, deleteRule, firstCallSetup, orderRules, saveCallSettings, saveRule, switchRule, tryRules } from "../src/lib/server/first-call/settings";
import { NO_REPORT_FILTERS } from "../src/lib/server/report-scope";
import { getMoreReportForTenant } from "../src/lib/server/reports/more";
import { findTool } from "../src/mcp/registry";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool(), q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const refused = async (work: () => Promise<unknown>, status: number, label: string, field?: string) => {
    const error = await work().then(() => null, (problem) => problem);
    assert.ok(error, `${label}: it went through`);
    assert.equal(error.status, status, `${label}: ${error.message}`);
    if (field) assert.ok(error.fields?.[field], `${label}: says nothing at ${field}, but ${JSON.stringify(error.fields)}`);
    checks++;
  };
  const tenantId = randomUUID(), otherTenant = randomUUID();
  try {
    for (const id of [tenantId, otherTenant]) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'First call rights check', now())`, [id]);
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'TELEPHONY', 'ENABLED')`, [randomUUID(), id]);
      await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3)`, [randomUUID(), id, { advancedReporting: true, generalSettings: { timezone: middayZone(), defaultPhoneCountry: "IN" } }]);
      for (const name of ["lead", "opportunity", "activity"]) await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [randomUUID(), id, name]);
    }
    const role = async (permissions: object, tenant = tenantId) => { const id = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenant, `Role ${id.slice(0, 4)}`, permissions]); return id; };
    const all = { recordAccess: "ALL", modules: { admin: "full", leads: "write" } }, own = { recordAccess: "OWN", modules: { leads: "write" } }, partner = { ...own, isPartnerRole: true };
    const roles = { admin: await role(all), rep: await role(own), partner: await role(partner), other: await role(all, otherTenant) }, teamId = randomUUID(), secondTeam = randomUUID();
    await q(`insert into "Team" (id, "tenantId", name) values ($1, $3, 'Admissions'), ($2, $3, 'Evening')`, [teamId, secondTeam, tenantId]);
    const person = async (name: string, roleId: string, team: string | null, managerId: string | null = null, tenant = tenantId) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`, [id, tenant, `${name}-${id.slice(0, 6)}@check.invalid`, name, roleId, team, managerId]);
      return id;
    };
    const adminId = await person("admin", roles.admin, null), manager = await person("manager", roles.rep, null), leader = await person("leader", roles.rep, null), partnerId = await person("partner", roles.partner, teamId), outsider = await person("outsider", roles.other, null, null, otherTenant);
    const anu = await person("anu", roles.rep, teamId, manager), bala = await person("bala", roles.rep, teamId), eve = await person("eve", roles.rep, secondTeam);
    await q(`update "Team" set "leadId" = $2 where id = $1`, [teamId, leader]);
    const admin = { id: adminId, tenantId, isTenantAdmin: true, role: { permissions: all } } as any, as = (id: string, permissions: object = own, more: object = {}) => ({ id, tenantId, role: { permissions }, ...more }) as any;
    const online = async (ids: string[], status = "ONLINE") => { for (const id of ids) await q(`insert into "AgentAvailability" (id, "tenantId", "userId", status, "lastSeenAt", "lastStatusChangeAt") values ($1, $2, $3, $4, now(), now() - interval '5 hours') on conflict ("tenantId", "userId") do update set status = excluded.status, "lastSeenAt" = now()`, [randomUUID(), tenantId, id, status]); };
    const form = { id: adminId, tenantId, isTenantAdmin: true, changeSource: { kind: "WEB_FORM" as const, label: "Website" } } as any;
    let phone = 9700000000;
    const settings = (more: object = {}) => ({ ...structuredClone(FIRST_RULE), hours: { days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", skipHolidays: false }, people: { from: "TEAM", teamId, userIds: [], ownerFirst: true }, ...more });
    const ruleOf = (more: object = {}) => ({ name: "New ones", isActive: true, module: "LEAD", opportunityTypeId: null, starts: ["NEW"], conditions: [], settings: settings(), ...more });

    await runInWorkspace(tenantId, async () => {
      const lead = async (values: object = {}, ownerId?: string) => (await createLeadForTenant(form, { name: "Asha Test", phone: String(++phone), source: "Website", ...values }, null, undefined, { ownerId })).id as string;
      const call = async (leadId: string) => (await q(`select * from "FirstCall" where "leadId" = $1 order by "createdAt" desc limit 1`, [leadId]))[0];
      const until = async (test: () => Promise<unknown>, label: string) => { for (let round = 0; round < 60; round++) { if (await test()) return; await new Promise((done) => setTimeout(done, 50)); } assert.fail(label); };
      const asked = async (leadId: string) => (await q(`select o."userId" from "FirstCallOffer" o join "FirstCall" f on f.id = o."firstCallId" where f."leadId" = $1 and o.status = 'OPEN' order by o."offeredAt"`, [leadId])).map((row) => row.userId);

      // ---- the settings page
      const empty = await firstCallSetup(admin);
      same([empty.rules.length, empty.settings.awayAfter, empty.settingsVersion, empty.options.phone], [0, 10, 0, "BY_HAND"], "an empty workspace has the start values and no phone system");
      check(empty.options.teams.length === 2 && empty.options.people.some((one) => one.id === anu) && !empty.options.people.some((one) => one.id === partnerId || one.id === outsider), "the choices hold the workspace's own staff, not a partner and nobody from elsewhere");
      await refused(() => createRule(admin, ruleOf({ name: " " })), 400, "a rule without a name", "name");
      await refused(() => createRule(admin, ruleOf({ starts: [] })), 400, "a rule that nothing starts", "starts");
      await refused(() => createRule(admin, ruleOf({ settings: settings({ people: { from: "TEAM", teamId: randomUUID(), userIds: [], ownerFirst: true } }) })), 400, "a team that isn't there", "settings.people.teamId");
      await refused(() => createRule(admin, ruleOf({ settings: settings({ people: { from: "PEOPLE", teamId: null, userIds: [outsider], ownerFirst: true } }) })), 400, "somebody from another workspace", "settings.people.userIds");
      await refused(() => createRule(admin, ruleOf({ settings: settings({ how: "BOT", bot: { id: randomUUID(), then: "CONNECT", message: { sms: null, whatsapp: null } } }) })), 400, "a voice bot that isn't there", "settings.bot.id");
      await refused(() => createRule(admin, ruleOf({ settings: settings({ how: "RING", order: "ALL" }) })), 400, "every phone ringing at once", "settings.order");
      await refused(() => createRule(admin, ruleOf({ settings: settings({ missed: { whatsapp: null, sms: { templateId: randomUUID(), blanks: {} } } }) })), 400, "a template that isn't there", "settings.missed.sms");
      const templateId = randomUUID();
      await q(`insert into "CommunicationTemplate" (id, "tenantId", name, channel, body, "isActive", "updatedAt") values ($1, $2, 'We tried', 'SMS', 'Hello {{first_name}}, we tried to call you. {{link}}', true, now())`, [templateId, tenantId]);
      const sms = (blanks: object) => settings({ missed: { whatsapp: null, sms: { templateId, blanks } } });
      const fields = (await firstCallSetup(admin)).options.templates.sms.find((one) => one.id === templateId)!.fields.map((field) => field.key);
      same(fields.length, 2, "a template comes with its blanks");
      await refused(() => createRule(admin, ruleOf({ settings: sms({ [fields[0]]: { from: "firstName" } }) })), 400, "a blank nobody filled", "settings.missed.sms");
      await refused(() => createRule(admin, ruleOf({ settings: sms({ [fields[0]]: { from: "firstName" }, [fields[1]]: { from: "link" } }) })), 400, "a booking link without a booking page", "settings.missed.sms");
      const website = await createRule(admin, ruleOf({ name: "Website", conditions: [{ field: "source", operator: "equals", value: "Website" }], settings: sms({ [fields[0]]: { from: "firstName" }, [fields[1]]: { from: "text", text: "Call us back" } }) })), rest = await createRule(admin, ruleOf({ name: "The rest", isActive: false }));
      let setup = await firstCallSetup(admin);
      same(setup.rules.map((rule) => [rule.name, rule.isActive, rule.problems.length]), [["Website", true, 0], ["The rest", false, 0]], "rules are kept in the order they were made");
      await orderRules(admin, { ids: [rest, website] });
      same((await firstCallSetup(admin)).rules.map((rule) => rule.id), [rest, website], "and can be put in another one");
      await refused(() => orderRules(admin, { ids: [rest] }), 409, "an order that leaves one out");
      await orderRules(admin, { ids: [website, rest] });
      setup = await firstCallSetup(admin);
      const { id: _id, version, problems: _problems, open: _open, ...body } = setup.rules[0] as any;
      await saveRule(admin, website, { name: body.name, isActive: true, module: "LEAD", opportunityTypeId: null, starts: ["NEW", "TYPED_IN"], conditions: body.conditions, settings: body.settings, version });
      await refused(() => saveRule(admin, website, { name: "Late", isActive: true, module: "LEAD", opportunityTypeId: null, starts: ["NEW"], conditions: [], settings: body.settings, version }), 409, "a save on top of somebody else's");
      await saveCallSettings(admin, { awayAfter: 15, nameOnAlert: true, version: 0 });
      await refused(() => saveCallSettings(admin, { awayAfter: 5, nameOnAlert: true, version: 0 }), 409, "settings somebody else changed");
      await refused(() => saveCallSettings(admin, { awayAfter: 9999, nameOnAlert: true, version: 1 }), 400, "a day of not using the CRM", "awayAfter");
      same((await firstCallSetup(admin)).settings, { awayAfter: 15, nameOnAlert: true }, "settings are kept");
      await q(`update "CommunicationTemplate" set "isActive" = false where id = $1`, [templateId]);
      check((await firstCallSetup(admin)).rules[0].problems[0]?.includes("template"), "a template that went away is said at the rule");
      await switchRule(admin, website, { isActive: false });
      await refused(() => switchRule(admin, website, { isActive: true }), 409, "switching on a rule that can't work");
      await q(`update "CommunicationTemplate" set "isActive" = true where id = $1`, [templateId]);
      await switchRule(admin, website, { isActive: true });
      const audit = await q(`select action from "AuditLog" where "tenantId" = $1 and "entityType" = 'FIRST_CALL_RULE' order by "createdAt"`, [tenantId]);
      check(audit.filter((row) => row.action === "CREATE").length === 2 && audit.filter((row) => row.action === "UPDATE").length >= 5, "every change is in the audit log");

      // ---- the test with a lead
      const quiet = await lead({ source: "Walk-in" }), walkIn = await tryRules(admin, { leadId: quiet, start: "NEW" });
      same([walkIn.rule, walkIn.off], [null, ["The rest"]], "no rule fits, but one that is off would");
      await online([anu]);
      const phoneless = await lead({ phone: null, email: `x${phone}@check.invalid`, source: "Website" }), dry = await tryRules(admin, { leadId: phoneless, start: "NEW" });
      check(dry.rule?.id === website && dry.stops?.includes("phone number"), "the rule fits, but there is no number");
      const people = (answer: { people: { id: string; state: string; isOwner: boolean }[] }) => answer.people.map((one) => [one.id, one.state, one.isOwner]);
      same(people(dry).sort(), [[anu, "FREE", false], [bala, "OFFLINE", false]].sort(), "who would be asked, and never a partner");
      await q(`update "Lead" set "ownerId" = $2 where id = $1`, [phoneless, anu]);
      same(people(await tryRules(admin, { leadId: phoneless, start: "NEW" })), [[anu, "FREE", true], [bala, "OFFLINE", false]], "the owner comes first");
      await refused(() => tryRules(admin, { leadId: randomUUID(), start: "NEW" }), 400, "a lead that isn't there", "leadId");

      // ---- who sees one, and what they may do
      await q(`update "Lead" set phone = null, "phoneCountryCode" = null, "phoneNational" = null where id = $1`, [quiet]);
      await online([anu, partnerId]); const one = await lead();
      await until(async () => (await asked(one)).length === 1, "asked");
      same(await asked(one), [anu], "a partner in the team is never asked, also when Online");
      const id = (await call(one)).id, sees = async (user: any) => (await listFirstCalls(user, new URLSearchParams())).calls.map((row) => row.id).includes(id);
      same([await sees(admin), await sees(as(anu)), await sees(as(manager)), await sees(as(leader))], [true, true, true, true], "the admin, whoever is asked, their manager and the team's lead see it");
      same([await sees(as(bala)), await sees(as(eve)), await waitingNow(as(eve))], [false, false, 0], "colleagues don't");
      await refused(() => listFirstCalls(as(partnerId, partner), new URLSearchParams()), 403, "a partner");
      await refused(() => firstCallDetail(as(eve), id), 404, "the details, for a colleague");
      await refused(() => firstCallsOfLead(as(eve), one), 404, "the first calls of a lead they can't open");
      await refused(() => firstCallDetail({ ...admin, id: outsider, tenantId: otherTenant }, id), 404, "somebody from another workspace");
      const [offered] = (await myOffers(as(anu))).calls;
      same([offered.id, offered.person.name, offered.phone, offered.phoneHidden, offered.leadId], [id, "Asha Test", null, true, null], "whoever is asked sees the name, not the number or the lead");
      const masked = (await firstCallDetail({ ...admin, isTenantAdmin: false, role: { permissions: { ...all, fieldPermissions: { leads: { phone: "hidden" } } } } } as any, id)).call, shown = (await firstCallDetail(admin, id)).call;
      check(!!shown.phone && !shown.phoneHidden && masked.phone === null && masked.phoneHidden, "a hidden phone number stays hidden, and an admin sees it");
      await refused(() => doFirstCall(as(anu), id, { do: "GIVE", userId: bala }), 403, "giving it away oneself");
      await refused(() => doFirstCall(as(leader), id, { do: "GIVE", userId: eve }), 400, "giving it to somebody the rule doesn't name", "userId");
      await refused(() => doFirstCall(as(leader), id, { do: "GIVE", userId: partnerId }), 400, "giving it to a partner", "userId");
      await refused(() => doFirstCall(as(eve), id, { do: "ACCEPT" }), 409, "accepting without being asked");
      await refused(() => doFirstCall(as(anu), id, { do: "STOP" }), 403, "stopping it without owning the lead");
      await doFirstCall(as(leader), id, { do: "GIVE", userId: bala });
      same(await asked(one), [bala], "the team's lead gives it to somebody else");
      const taken = await doFirstCall(as(bala), id, { do: "ACCEPT" }) as any;
      check(taken.byHand && taken.phone && taken.canOpen, "without a phone system they get the number to dial, and the lead is theirs");
      await refused(() => doFirstCall(as(eve), id, { do: "RESULT", answered: true }), 404, "a colleague saying how it went");
      await doFirstCall(as(bala), id, { do: "RESULT", answered: true });
      same([(await call(one)).endReason, (await call(one)).reachedBy], ["REACHED", bala], "they say they spoke");
      const ended = await listFirstCalls(admin, new URLSearchParams("view=ENDED"));
      same([ended.counts.ENDED, ended.calls.map((row) => [row.leadId, row.endReason])], [2, [[one, "REACHED"], [phoneless, "CANNOT_CALL"]]], "both are under Ended, the one without a phone number too");
      check((await firstCallsOfLead(as(bala), one)).calls[0].offers.length === 2, "the lead's page tells who was asked");
      const stopped = await lead({}, bala);
      await until(async () => (await call(stopped))?.status === "OFFERING", "asked");
      await doFirstCall(as(bala), (await call(stopped)).id, { do: "STOP", note: "Came in person" });
      same([(await call(stopped)).endReason, (await call(stopped)).endNote], ["STOPPED", "Came in person"], "the owner stops it, with a note");

      // ---- the report
      const report = (user: any, filters = NO_REPORT_FILTERS) => getMoreReportForTenant(user, "first_calls", filters);
      const whole = await report(admin), person = (from: any, id: string) => from.people.find((row: any) => row.personId === id);
      same([whole.totals.came, whole.totals.called, whole.totals.quick, whole.totals.reached, whole.totals.open], [3, 1, 1, 1, 0], "the report counts every first call once");
      same([whole.rules.map((row: any) => [row.rule, row.came]), whole.tries, whole.ends.map((row: any) => [row.reason, row.count]).sort()], [[["Website", 3]], [{ call: 1, reached: 1 }], [["CANNOT_CALL", 1], ["REACHED", 1], ["STOPPED", 1]]], "by rule, call and end");
      same([person(whole, bala).taken, person(whole, bala).reached, whole.people.some((row: any) => row.personId === partnerId)], [1, 1, false], "a person's own work");
      same((await report(as(eve, { recordAccess: "TEAM", modules: { leads: "write", reports: "read" } }))).totals.came, 0, "a manager sees nothing of leads they can't open");
      const narrowed = await report(admin, { ...NO_REPORT_FILTERS, ownerIds: [bala] });
      same([narrowed.totals.came, narrowed.people.map((row: any) => row.personId)], [2, [bala]], "one person's leads and work");
      same((await report({ ...admin, id: outsider, tenantId: otherTenant })).totals.came, 0, "another workspace has its own");

      // ---- for AI apps
      const ask = async (user: any, input: object, showContacts = false) => (await (findTool("list_first_calls") as any).run({ caller: { showContacts }, reader: user, writer: user }, { show: "now", page: 1, ...input })).data;
      const told = await ask(admin, { show: "ended" });
      same([told.endedLast30Days, told.total, told.firstCalls.map((row: any) => row.state), told.firstCalls.some((row: any) => "phone" in row)], [3, 3, ["Stopped by staff", "Spoke to them", "Can't be called"], false], "an AI app reads the list, without numbers");
      check((await ask(admin, { show: "ended" }, true)).firstCalls[0].phone, "and with them where the workspace shows contacts to AI apps");
      same((await ask(as(eve), { show: "ended" })).firstCalls, [], "it sees no more than the person");

      // ---- away
      await q(`update "AgentAvailability" set "lastSeenAt" = now() - interval '40 minutes' where "userId" = $1`, [anu]);
      same((await tryRules(admin, { leadId: phoneless, start: "NEW" })).people.find((one) => one.id === anu)?.state, "AWAY", "Online without using the CRM is Away");
      same([(await sawPerson(as(anu))).away, (await tryRules(admin, { leadId: phoneless, start: "NEW" })).people.find((one) => one.id === anu)?.state], [false, "FREE"], "using it again ends that");

      // ---- merged leads
      await online([anu, bala], "OFFLINE");
      const kept = await lead(), twin = await lead(), single = await lead(), calledTwin = await lead();
      for (const each of [kept, twin, calledTwin]) await until(async () => (await call(each))?.status === "OFFERING", "waiting for somebody");
      await doFirstCall(admin, (await call(single)).id, { do: "STOP" });
      const merge = async (keep: string, go: string) => { const matchId = randomUUID(); await q(`insert into "DedupeMatch" (id, "tenantId", "entityType", "recordIds", "matchedRuleType", status, "updatedAt") values ($1, $2, 'LEAD', $3, 'PHONE', 'PENDING', now())`, [matchId, tenantId, [keep, go]]); await mergeRecordsForTenant(admin, { matchId, survivorId: keep }); };
      await merge(single, calledTwin);
      check((await q(`select 1 from "FirstCall" where "leadId" = $1 and "endedAt" is null`, [single])).length === 1, "an open first call goes over to the kept lead");
      await merge(kept, twin);
      await q(`update "FirstCall" set "nextAt" = now() - interval '1 second' where "tenantId" = $1 and "endedAt" is null`, [tenantId]);
      await advanceDue();
      const open = await q(`select "leadId" from "FirstCall" where "tenantId" = $1 and "endedAt" is null and "leadId" = any($2::text[])`, [tenantId, [kept, twin]]);
      same(open.map((row) => row.leadId), [kept], "of two that waited, one is left");

      // ---- a rule that goes
      await deleteRule(admin, website);
      const left = await call(kept);
      check(!left.endedAt && !left.ruleId && left.settings.people.teamId === teamId, "whoever waits is still called after the rule is deleted");
      same((await firstCallSetup(admin)).rules.length, 1, "the rule is gone");
    });
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => String(row.table_name));
    for (const id of [tenantId, otherTenant]) {
      for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [id]).catch(() => undefined);
      await q(`delete from "Tenant" where id = $1`, [id]);
    }
  }
  console.log(`first-call-access-smoke: ${checks} checks passed`);
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
