/**
 * Local-only real-database check of targets (migration 0216):
 *   - the triggers note who and what a record moved to, and nothing else;
 *   - each ready-made figure and a custom one count what they say, once per record, for the right person,
 *     when a record is handed over, moves on, or its person changes team;
 *   - the narrowest number applies, repeating or for one month, and can be given back;
 *   - points come at the step, go when the number drops, and can be redeemed only once the month has closed;
 *   - a month closes two hours after it ends and doesn't change any more;
 *   - a person is told once; a change to what is counted waits for the next month;
 *   - numbers from a file, deleting and restoring.
 * Temporary tenant, removed afterwards.
 * Run: tsx scripts/targets-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { getPointsSummaryForUser, requestGamificationRedemption } from "../src/lib/server/gamification";
import { getTenantTimeZone } from "../src/lib/server/date-format";
import { startOfWorkspaceDay, workspaceDay } from "../src/lib/server/reports/period";
import { getTargetBoard } from "../src/lib/server/leaderboard";
import { executeReportQueryForTenant } from "../src/lib/server/reporting-query";
import { getMoreReportForTenant } from "../src/lib/server/reports/more";
import { NO_REPORT_FILTERS } from "../src/lib/server/report-scope";
import { targetChoices, targetFields } from "../src/lib/server/targets/choices";
import { assertSees, myTargets, targetPage } from "../src/lib/server/targets/progress";
import { previewTarget, targetRecords } from "../src/lib/server/targets/records";
import { applyImport, checkImport } from "../src/lib/server/targets/import";
import { refreshAllTargets, refreshTarget } from "../src/lib/server/targets/refresh";
import { archiveTarget, copyLastPeriod, createTarget, getTarget, restoreTarget, setNumbers, targetNumbers, updateTarget } from "../src/lib/server/targets/store";
import { periodStart, shiftPeriod } from "../src/lib/targets";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as any[];
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const same = (value: unknown, wanted: unknown, label: string) => { assert.deepEqual(value, wanted, label); checks++; };
  const refused = async (work: Promise<unknown>, words: RegExp, label: string) => { await assert.rejects(work, words, label); checks++; };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Targets check', now())`, [tenantId]);
    for (const [key, label, category] of [["NEW", "New", "OPEN"], ["CONTACTED", "Contacted", "OPEN"], ["FOLLOW_UP", "Follow up", "OPEN"], ["CONVERTED", "Converted", "CONVERTED"]]) {
      await q(`insert into "LeadStatusDefinition" (id, "tenantId", key, label, category) values ($1, $2, $3, $4, $5) on conflict do nothing`, [randomUUID(), tenantId, key, label, category]);
    }
    const role = async (name: string, permissions: unknown) => { const id = randomUUID(); await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, name, JSON.stringify(permissions)]); return id; };
    const adminRole = await role("Admin", { recordAccess: "ALL", modules: { admin: "full" }, isTenantAdmin: true });
    const staffRole = await role("Counsellor", { recordAccess: "OWN" });
    const partnerRole = await role("Partner", { isPartnerRole: true });
    const team = async (name: string) => { const id = randomUUID(); await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, $3)`, [id, tenantId, name]); return id; };
    const [north, south] = [await team("North"), await team("South")];
    const person = async (name: string, roleId: string, teamId: string | null, email = `${name.toLowerCase()}.${tenantId.slice(0, 8)}@example.com`) => {
      const id = randomUUID();
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", status, "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, 'ACTIVE', now())`, [id, tenantId, email, name, roleId, teamId]);
      return id;
    };
    const admin = (await getCurrentUserById(await person("Admin", adminRole, null))) as any;
    const [asha, ravi, mina] = [await person("Asha", staffRole, north), await person("Ravi", staffRole, north), await person("Mina", staffRole, south)];
    await person("Partner", partnerRole, null);
    const object = async (name: string) => { const id = randomUUID(); await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [id, tenantId, name]); return id; };
    const [leadObject, opportunityObject] = [await object("lead"), await object("opportunity")];
    const lead = async (ownerId: string | null, status = "NEW", source = "Website") => { const id = randomUUID(); await q(`insert into "Lead" (id, "tenantId", "objectId", name, "ownerId", status, source, "updatedAt", tags) values ($1, $2, $3, 'Sample lead', $4, $5, $6, now(), '{}')`, [id, tenantId, leadObject, ownerId, status, source]); return id; };
    const setLead = (id: string, set: string, value: unknown) => q(`update "Lead" set ${set} = $2 where id = $1`, [id, value]);

    const timeZone = await getTenantTimeZone(tenantId);
    const today = workspaceDay(new Date(), timeZone);
    const month = periodStart(today, "MONTH");
    const next = shiftPeriod(month, "MONTH", 1);
    const afterMonth = (hours: number) => new Date(startOfWorkspaceDay(next, timeZone).getTime() + hours * 3_600_000);
    const target = (name: string, definition: unknown, extra: Record<string, unknown> = {}) => createTarget(admin, { name, weekly: false, monthly: true, startsOn: month, definition, ...extra });
    const everyone = (id: string, amount: number) => setNumbers(admin, id, [{ periodType: "MONTH", scope: "EVERYONE", repeats: true, periodStart: month, amount }]);
    const result = async (id: string, who: string, start = month) => { const [row] = await q(`select value::float8 as value, goal::float8 as goal from "TargetResult" where "targetId" = $1 and "subjectId" = $2 and "periodStart" = $3::date and "periodType" = 'MONTH'`, [id, who, start]); return row ? [row.value, row.goal] : null; };
    const count = async (id: string, who: string, now?: Date) => { await refreshTarget(tenantId, id, now); return (await result(id, who))?.[0] ?? 0; };

    // 1. What the triggers note.
    const history = (id: string) => q(`select created, state, "previousState", "ownerId", "previousOwnerId" from "RecordHistory" where "recordId" = $1 order by id`, [id]);
    const first = await lead(null);
    await setLead(first, "name", "Renamed");
    await setLead(first, '"ownerId"', asha);
    await setLead(first, "status", "Follow up");
    same(await history(first), [
      { created: true, state: "NEW", previousState: null, ownerId: null, previousOwnerId: null },
      { created: false, state: "NEW", previousState: "NEW", ownerId: asha, previousOwnerId: null },
      { created: false, state: "FOLLOW_UP", previousState: "NEW", ownerId: asha, previousOwnerId: asha },
    ], "a new lead, a new owner and a new status are noted; a new name isn't");
    const removed = await lead(asha);
    await q(`delete from "Lead" where id = $1`, [removed]);
    same((await history(removed)).length, 0, "a lead that is gone leaves nothing behind");

    // 2. Whose it is after a hand-over.
    const created = await target("Leads created", { kind: "READY", metric: "LEADS_CREATED" });
    const createdNow = await target("Leads created, owner now", { kind: "READY", metric: "LEADS_CREATED", credit: "NOW" });
    await everyone(created.id, 2);
    same(await count(created.id, asha), 1, "a lead added without an owner counts for the first one it got");
    const second = await lead(asha);
    await setLead(second, '"ownerId"', ravi);
    same([await count(created.id, asha), await count(created.id, ravi)], [2, 0], "handed over: it stays with whoever had it then");
    same([await count(createdNow.id, asha), await count(createdNow.id, ravi)], [1, 1], "or moves to whoever has it now, if the target says so");
    await q(`update "Lead" set "deletedAt" = now() where id = $1`, [second]);
    same(await count(created.id, asha), 1, "a deleted lead isn't counted");
    await q(`update "Lead" set "deletedAt" = null where id = $1`, [second]);
    same(await count(created.id, asha), 2, "and counts again when it is restored");

    // 3. Moved to a status: once per month, for good or only while it stays.
    const moved = await target("Follow ups", { kind: "READY", metric: "LEADS_MOVED", statuses: ["Follow up"] });
    const stays = await target("Follow ups that stay", { kind: "READY", metric: "LEADS_MOVED", statuses: ["FOLLOW_UP"], mustStay: true });
    await setLead(first, "status", "NEW");
    same([await count(moved.id, asha), await count(stays.id, asha)], [1, 0], "a lead that moved on still counts, unless it has to stay");
    await setLead(first, "status", "FOLLOW_UP");
    await setLead(first, "status", "follow-up");
    same([await count(moved.id, asha), await count(stays.id, asha)], [1, 1], "there twice, or its status written another way, is still one");
    const converted = await target("Converted", { kind: "READY", metric: "LEADS_CONVERTED" });
    await setLead(first, "status", "CONVERTED");
    same(await count(converted.id, asha), 1, "converted counts");
    await setLead(first, "status", "NEW");
    same(await count(converted.id, asha), 0, "and no longer when it is opened again");

    // 4. Opportunities and their value.
    const type = async (name: string) => { const id = randomUUID(); await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, opportunityObject, name]); return id; };
    const stage = async (typeId: string, name: string, order: number, won: boolean) => { const id = randomUUID(); await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $6, now())`, [id, tenantId, typeId, name, order, won]); return id; };
    const [degree, course] = [await type("Degree"), await type("Course")];
    const [open, won, openCourse, wonCourse] = [await stage(degree, "New", 1, false), await stage(degree, "Won", 2, true), await stage(course, "New", 1, false), await stage(course, "Won", 2, true)];
    const opportunity = async (ownerId: string, typeId: string, stageId: string, amount: number) => { const id = randomUUID(); await q(`insert into "Opportunity" (id, "tenantId", "objectId", "leadId", "opportunityTypeId", "stageId", title, amount, "ownerId", "updatedAt") values ($1, $2, $3, $4, $5, $6, 'Sample opportunity', $7, $8, now())`, [id, tenantId, opportunityObject, first, typeId, stageId, amount, ownerId]); return id; };
    const value = await target("Value won", { kind: "READY", metric: "WON_VALUE" });
    const degrees = await target("Degrees won", { kind: "READY", metric: "OPPORTUNITIES_WON", opportunityTypeId: degree });
    const deal = await opportunity(asha, degree, open, 1000);
    await opportunity(asha, course, wonCourse, 250.5);
    await opportunity(asha, course, openCourse, 99);
    await q(`update "Opportunity" set "stageId" = $2 where id = $1`, [deal, won]);
    await q(`update "Opportunity" set "ownerId" = $2 where id = $1`, [deal, ravi]);
    same([await count(value.id, asha), await count(degrees.id, asha), await count(degrees.id, ravi)], [1250.5, 1, 0], "won value adds up, one type counts alone, and the win stays with who won it");

    // 5. Work: calls, tasks and dispositions count for who did them.
    const call = (agentId: string, direction: string, status: string, duration: number, metadata: unknown = {}) => q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "startedAt", metadata) values (gen_random_uuid(), $1, 'plivo', $2, $3, $4, $5, $6, now(), $7)`, [tenantId, randomUUID(), direction, status, duration, agentId, JSON.stringify(metadata)]);
    await call(asha, "OUTBOUND", "completed", 90);
    await call(asha, "OUTBOUND", "no-answer", 0);
    await call(asha, "INBOUND", "completed", 60);
    await call(asha, "OUTBOUND", "completed", 600, { voiceBotCallId: "x" });
    const [made, connected, talk] = [await target("Calls", { kind: "READY", metric: "CALLS_MADE" }), await target("Connected", { kind: "READY", metric: "CALLS_CONNECTED" }), await target("Talk", { kind: "READY", metric: "TALK_TIME" })];
    same([await count(made.id, asha), await count(connected.id, asha), await count(talk.id, asha)], [2, 2, 2.5], "calls made are outgoing, connected and talk time are both ways, and a bot's calls are nobody's");
    const task = (ownerId: string, completedBy: string | null, status: string) => q(`insert into "Task" (id, "tenantId", title, "ownerId", "completedBy", status, "completedAt") values ($1, $2, 'Call back', $3, $4, $5, case when $5 = 'COMPLETED' then now() end)`, [randomUUID(), tenantId, ownerId, completedBy, status]);
    await task(ravi, asha, "COMPLETED"); await task(asha, null, "COMPLETED"); await task(asha, null, "OPEN");
    const tasks = await target("Tasks", { kind: "READY", metric: "TASKS_COMPLETED" });
    same([await count(tasks.id, asha), await count(tasks.id, ravi)], [2, 0], "a task counts for who completed it");
    await q(`insert into "CallDisposition" (id, "tenantId", "createdBy", "createdAt") values ($1, $2, $3, now())`, [randomUUID(), tenantId, asha]);
    same(await count((await target("Dispositions", { kind: "READY", metric: "DISPOSITIONS" })).id, asha), 1, "a disposition counts for who saved it");

    const [catalog, university, program, started, enrolled, application] = Array.from({ length: 6 }, () => randomUUID());
    await q(`insert into "ProductCatalog" (id, "tenantId", name) values ($1, $2, 'Sample')`, [catalog, tenantId]);
    await q(`insert into "University" (id, "tenantId", "catalogId", name) values ($1, $2, $3, 'Sample')`, [university, tenantId, catalog]);
    await q(`insert into "Program" (id, "tenantId", "universityId", name) values ($1, $2, $3, 'Sample')`, [program, tenantId, university]);
    for (const [id, name, isWon] of [[started, "Started", false], [enrolled, "Enrolled", true]]) await q(`insert into "ApplicationStage" (id, "tenantId", "programId", name, "isWon") values ($1, $2, $3, $4, $5)`, [id, tenantId, program, name, isWon]);
    await q(`insert into "Application" (id, "tenantId", "applicationNumber", "programId", "stageId", "ownerId") values ($1, $2, 'A-1', $3, $4, $5)`, [application, tenantId, program, started, asha]);
    const [begun, enrolments] = [await target("Applications", { kind: "READY", metric: "APPLICATIONS_STARTED" }), await target("Enrolments", { kind: "READY", metric: "APPLICATIONS_ENROLLED" })];
    same([await count(begun.id, asha), await count(enrolments.id, asha)], [1, 0], "an application that was started counts as started");
    await q(`update "Application" set "stageId" = $2 where id = $1`, [application, enrolled]);
    same(await count(enrolments.id, asha), 1, "and as enrolled once it is");

    // 6. A target of the workspace's own.
    await lead(mina, "NEW", "Referral");
    const custom = await target("Referrals", { kind: "CUSTOM", records: "lead", date: "createdAt", of: "count", conditions: [{ field: "source", operator: "is", value: "Referral" }] });
    same([await count(custom.id, mina), await count(custom.id, asha)], [1, 0], "own conditions count only what meets them");
    const amounts = await target("Pipeline added", { kind: "CUSTOM", records: "opportunity", date: "createdAt", of: "sum", field: "amount", conditions: [] });
    same([amounts.unit, await count(amounts.id, asha)], ["money", 1349.5], "a sum adds up its field, for the owner at the time");
    await refused(target("Mine", { kind: "CUSTOM", records: "lead", date: "createdAt", of: "count", conditions: [{ field: "ownerId", operator: "is", value: "@me" }] }), /can't say "me"/, "a condition can't say me");
    await refused(target("Joined", { kind: "CUSTOM", records: "lead", date: "lastActivityAt", of: "count", conditions: [] }), /can't decide the week or month/, "a joined date can't decide the month");
    await refused(target("Nothing", { kind: "CUSTOM", records: "lead", date: "createdAt", of: "count", conditions: [{ field: "nope", operator: "is", value: "x" }] }), /have no field "nope"/, "an unknown field is named");
    await refused(target("referrals ", { kind: "READY", metric: "LEADS_CREATED" }), /Another target has this name/, "two targets can't share a name");
    await refused(target("Too early", { kind: "READY", metric: "LEADS_CREATED" }, { startsOn: shiftPeriod(month, "MONTH", -1) }), /this month or later/, "it can't start in the past");

    // 7. Teams: results stay with the team the person was in.
    const teamWork = await target("Team leads", { kind: "READY", metric: "LEADS_CREATED" });
    await setNumbers(admin, teamWork.id, [{ periodType: "MONTH", scope: "EVERYONE", repeats: true, periodStart: month, amount: 5 }]);
    const northBefore = await result(teamWork.id, north);
    await q(`update "User" set "teamId" = $2 where id = $1`, [asha, south]);
    await lead(asha);
    await refreshTarget(tenantId, teamWork.id);
    same(northBefore, [2, 10], "a team's number is its people's added up, and so is its result");
    same([await result(teamWork.id, north), await result(teamWork.id, south)], [[2, 5], [2, 10]], "somebody who moved leaves what they did behind, and takes their number along");
    await q(`update "User" set "teamId" = $2 where id = $1`, [asha, north]);

    // 8. Which number applies.
    await setNumbers(admin, teamWork.id, [
      { periodType: "MONTH", scope: "TEAM_EACH", subjectId: north, repeats: true, periodStart: month, amount: 8 },
      { periodType: "MONTH", scope: "PERSON", subjectId: asha, repeats: true, periodStart: month, amount: 12 },
      { periodType: "MONTH", scope: "PERSON", subjectId: asha, repeats: false, periodStart: next, amount: 20 },
      { periodType: "MONTH", scope: "TEAM", subjectId: south, repeats: true, periodStart: month, amount: 50 },
    ]);
    const numberOf = async (start: string, id: string) => { const view = await targetNumbers(admin, teamWork.id, "MONTH", start); const found = view.people.find((item) => item.id === id)!; return [found.amount, found.from]; };
    same([await numberOf(month, asha), await numberOf(month, ravi), await numberOf(month, mina)], [[12, "PERSON"], [8, "TEAM_EACH"], [5, "EVERYONE"]], "own number, then the team's, then everyone's");
    same([await numberOf(next, asha), await numberOf(shiftPeriod(month, "MONTH", 2), asha)], [[20, "PERSON"], [12, "PERSON"]], "one month's own number, then the repeating one again");
    same(await result(teamWork.id, south), [2, 50], "a number typed for the team wins over its people's");
    check(!(await targetNumbers(admin, teamWork.id, "MONTH", month)).people.some((item) => item.name === "Partner"), "a partner login has no target");
    await setNumbers(admin, teamWork.id, [{ periodType: "MONTH", scope: "PERSON", subjectId: asha, repeats: true, periodStart: next, clear: true }]);
    same([await numberOf(month, asha), await numberOf(next, asha)], [[12, "PERSON"], [8, "TEAM_EACH"]], "given back from next month: this month keeps its own");
    await setNumbers(admin, teamWork.id, [{ periodType: "MONTH", scope: "PERSON", subjectId: ravi, repeats: false, periodStart: next, amount: null }]);
    same(await numberOf(next, ravi), [null, "PERSON"], "somebody can have no number for a month");
    same([await copyLastPeriod(admin, teamWork.id, "MONTH", shiftPeriod(next, "MONTH", 1)), await numberOf(shiftPeriod(next, "MONTH", 1), ravi)], [1, [null, "PERSON"]], "the month before can be copied");
    const later = (months: number) => shiftPeriod(month, "MONTH", months);
    await setNumbers(admin, teamWork.id, [asha, mina].map((subjectId) => ({ periodType: "MONTH", scope: "PERSON", subjectId, repeats: false, periodStart: later(5), amount: 7 })));
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [mina]);
    same([await copyLastPeriod(admin, teamWork.id, "MONTH", later(6)), await numberOf(later(6), asha)], [1, [7, "PERSON"]], "somebody who left doesn't stop the others' numbers from being copied");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [mina]);
    await refused(setNumbers(admin, teamWork.id, [{ periodType: "MONTH", scope: "EVERYONE", repeats: true, periodStart: shiftPeriod(month, "MONTH", -1), amount: 1 }]), /is over/, "a month that is over keeps its numbers");

    // 9. Points and a badge.
    await q(`insert into "GamificationSettings" (id, "tenantId", "redemptionCatalog") values ($1, $2, $3)`, [randomUUID(), tenantId, JSON.stringify([{ key: "mug", name: "Mug", pointsCost: 60, rewardType: "INTERNAL_PERK" }])]);
    const badge = randomUUID();
    await q(`insert into "Badge" (id, "tenantId", name, "criteriaRules") values ($1, $2, 'Finisher', '{}')`, [badge, tenantId]);
    const steps = [{ periodType: "MONTH", percent: 100, points: 60, badgeId: badge }, { periodType: "MONTH", percent: 150, points: 40 }];
    const rewarded = await target("Rewarded", { kind: "READY", metric: "LEADS_MOVED", statuses: ["CONTACTED"], mustStay: true }, { monthlyRewards: true, steps });
    await everyone(rewarded.id, 2);
    const worked = [await lead(ravi), await lead(ravi), await lead(ravi)];
    for (const id of worked.slice(0, 2)) await setLead(id, "status", "CONTACTED");
    const raviUser = (await getCurrentUserById(ravi)) as any;
    const summary = () => getPointsSummaryForUser(raviUser, ravi);
    const badges = async () => (await q(`select count(*)::int as n from "UserBadge" where "userId" = $1`, [ravi]))[0].n;
    await Promise.all([refreshTarget(tenantId, rewarded.id), refreshTarget(tenantId, rewarded.id)]);
    await refreshTarget(tenantId, rewarded.id);
    same([await summary(), await badges()], [{ balance: 60, waiting: 60, redeemable: 0 }, 1], "the step is given once, and its points wait for the month to end");
    await refused(requestGamificationRedemption(raviUser, { catalogItemKey: "mug" } as any), /POINTS_WAITING_FOR_TARGET/, "they can't be redeemed yet");
    await setLead(worked[2], "status", "CONTACTED");
    await refreshTarget(tenantId, rewarded.id);
    same((await summary()).balance, 100, "the next step adds its own");
    await setLead(worked[2], "status", "NEW"); await setLead(worked[1], "status", "NEW");
    await refreshTarget(tenantId, rewarded.id); await refreshTarget(tenantId, rewarded.id);
    same([await summary(), await badges()], [{ balance: 0, waiting: 0, redeemable: 0 }, 0], "the number dropped: points and badge go again, once");
    await setLead(worked[1], "status", "CONTACTED");
    await refreshTarget(tenantId, rewarded.id);
    same([(await summary()).balance, await badges()], [60, 1], "and come back when it is reached again");
    await everyone(rewarded.id, 4);
    same((await summary()).balance, 60, "raising the number later takes nothing back");
    const told = (await q(`select title, message from "Notification" where "userId" = $1 and data->>'targetId' = $2`, [ravi, rewarded.id]));
    check(told.length === 1 && /You reached your target: Rewarded/.test(told[0].title) && /^2 of 2 for /.test(told[0].message), `the person is told once (${JSON.stringify(told)})`);

    // 10. The month closes.
    await refreshTarget(tenantId, rewarded.id, afterMonth(1));
    same((await summary()).waiting, 60, "an hour after the month it is still open");
    await refreshTarget(tenantId, rewarded.id, afterMonth(2.1));
    same(await summary(), { balance: 60, waiting: 0, redeemable: 60 }, "two hours after, its points can be redeemed");
    await setLead(worked[0], "status", "NEW"); await setLead(worked[1], "status", "NEW");
    await refreshTarget(tenantId, rewarded.id, afterMonth(3));
    same([(await summary()).balance, (await result(rewarded.id, ravi))![0]], [60, 2], "what happens later changes nothing");
    const asked = await Promise.allSettled([1, 2].map(() => requestGamificationRedemption(raviUser, { catalogItemKey: "mug" } as any)));
    same([asked.filter((item) => item.status === "fulfilled").length, (await summary()).balance], [1, 0], "pressed twice at once, the points are spent once");

    // 11. Changing what is counted.
    const changing = await target("Changing", { kind: "READY", metric: "LEADS_CREATED" });
    const input = { name: "Changing", weekly: false, monthly: true, startsOn: month, definition: { kind: "READY", metric: "CALLS_MADE" } };
    await updateTarget(admin, changing.id, input);
    same([(await result(changing.id, asha))?.[0], (await getTarget(admin, changing.id)).changesFrom], [2, null], "on its first day a change counts at once");
    await q(`update "Target" set "createdAt" = now() - interval '3 days' where id = $1`, [changing.id]);
    await updateTarget(admin, changing.id, { ...input, definition: { kind: "READY", metric: "TASKS_COMPLETED" }, note: "x" });
    await call(asha, "OUTBOUND", "completed", 30);
    same([await count(changing.id, asha), (await getTarget(admin, changing.id)).changesFrom], [3, next], "later it waits for the next month, and says so");

    // 12. Numbers from a file.
    const [{ email }] = await q(`select email from "User" where id = $1`, [mina]);
    const file = [
      { email: `  ${email.toUpperCase()} `, target: "leads CREATED", period: "every month", number: "1,250" }, { email, target: "Leads created", period: next.slice(0, 7), number: "₹ 40" },
      { email: "nobody@example.com", target: "Leads created", period: "", number: "4" }, { email, target: "Leads created", period: "2020-01", number: "4" }, { email, target: "Leads created", period: next.slice(0, 7), number: "5" }, { email, target: "Leads created", period: next, number: "five" },
    ];
    const looked = await checkImport(admin, file, null);
    same([looked.ready, looked.rows.map((row) => row.problem)], [2, [null, null, "Nobody here has this email", "This week or month is over", "Row 3 already sets this", "This target has no weekly number"]], "each row says what is wrong with it");
    same((await q(`select count(*)::int as n from "TargetNumber" where "targetId" = $1 and scope = 'PERSON'`, [created.id]))[0].n, 0, "looking saves nothing");
    await applyImport(admin, file, null);
    const imported = async (start: string) => (await targetNumbers(admin, created.id, "MONTH", start)).people.find((item) => item.id === mina)!.amount;
    same([await imported(month), await imported(next), await imported(shiftPeriod(next, "MONTH", 1))], [1250, 40, 1250], "the rows without a problem are saved");

    // 13. Deleting and restoring, and a field that went away.
    await archiveTarget(admin, created.id);
    await lead(mina);
    const before = await result(created.id, mina);
    same([await refreshTarget(tenantId, created.id), await result(created.id, mina)], [{ periods: 0, reached: 0 }, before], "a deleted target stops counting and keeps what it had");
    await restoreTarget(admin, created.id);
    same((await result(created.id, mina))?.[0], (before?.[0] ?? 0) + 1, "restored, it goes on from there");
    await q(`update "TargetDefinition" set definition = jsonb_set(definition, '{conditions,0,field}', '"customFields.gone"') where "targetId" = $1`, [custom.id]);
    await refreshTarget(tenantId, custom.id);
    check(/isn't in this workspace any more/.test((await getTarget(admin, custom.id)).problem ?? "") && (await result(custom.id, mina))![0] === 1, "a target that can't be counted says why and keeps its last numbers");
    // What ended while it was deleted, or while it had no weekly number, isn't counted or paid afterwards.
    const away = await target("Away", { kind: "READY", metric: "LEADS_CREATED" }, { monthlyRewards: true, steps: [{ periodType: "MONTH", percent: 100, points: 10 }] });
    await everyone(away.id, 1);
    await archiveTarget(admin, away.id);
    const back = (months: number) => shiftPeriod(month, "MONTH", -months);
    await q(`update "Target" set "startsOn" = $2::date, "archivedAt" = $3 where id = $1`, [away.id, back(4), startOfWorkspaceDay(shiftPeriod(back(2), "WEEK", 1), timeZone)]);
    await q(`delete from "TargetPeriod" where "targetId" = $1`, [away.id]);
    await q(`update "TargetNumber" set "periodStart" = $2::date where "targetId" = $1`, [away.id, back(4)]);
    await q(`update "Lead" set "createdAt" = $2 where id = $1`, [await lead(asha), startOfWorkspaceDay(back(1), timeZone)]);
    await restoreTarget(admin, away.id);
    const closedOf = (type: string) => q(`select "periodStart"::text as start, "countedAt" is not null as counted, "finalAt" is not null as final from "TargetPeriod" where "targetId" = $1 and "periodType" = $2 order by 1`, [away.id, type]);
    same((await closedOf("MONTH")).map((row) => [row.start, row.counted, row.final]), [[back(4), true, true], [back(3), true, true], [back(2), false, true], [back(1), false, true], [month, true, false]], "months that ended before it was deleted are counted, those in between aren't");
    same([await result(away.id, asha, back(1)), (await q(`select count(*)::int as n from "TargetRewardGiven" where "targetId" = $1 and "periodStart" = $2::date`, [away.id, back(1)]))[0].n], [null, 0], "and nobody gets points for them");
    await updateTarget(admin, away.id, { name: "Away", weekly: true, monthly: true, startsOn: back(4), definition: { kind: "READY", metric: "LEADS_CREATED" }, steps: [] });
    const weeks = await closedOf("WEEK");
    check(weeks.length > 12 && weeks.slice(0, -1).every((row) => row.final && !row.counted) && weeks.at(-1)!.counted && !weeks.at(-1)!.final, "a weekly number switched on later starts with this week");
    // One week that takes too long to count doesn't stop the target's others.
    const busy = await getPool().connect();
    try {
      await busy.query("begin"); await busy.query('lock table "Lead" in access exclusive mode');
      const ran = await refreshTarget(tenantId, away.id, new Date(), 300);
      check(ran?.periods === 2 && /takes too long/.test((await getTarget(admin, away.id)).problem ?? ""), `a count that takes too long is said, and nothing is thrown (${JSON.stringify(ran)})`);
    } finally { await busy.query("rollback"); busy.release(); }
    await refreshTarget(tenantId, away.id);
    same((await getTarget(admin, away.id)).problem, null, "and it is counted again as soon as it can be");
    const all = await refreshAllTargets();
    check(all.failed === 0 && all.targets > 10, `the job counts every target (${JSON.stringify(all)})`);

    // 14. Who sees what: a person their own, a manager their team's, an admin everybody's.
    const seen = await target("Seen", { kind: "READY", metric: "LEADS_CREATED" });
    await setNumbers(admin, seen.id, [{ periodType: "MONTH", scope: "EVERYONE", repeats: true, periodStart: month, amount: 1 }, { periodType: "MONTH", scope: "TEAM", subjectId: north, repeats: true, periodStart: month, amount: 500 }]);
    const managerRole = await role("Manager", { recordAccess: "TEAM", modules: { reports: "read" } });
    const boss = (await getCurrentUserById(await person("Boss", managerRole, north))) as any;
    const [ashaUser, minaUser] = [(await getCurrentUserById(asha)) as any, (await getCurrentUserById(mina)) as any];
    await refreshTarget(tenantId, seen.id);
    const names = async (user: any) => { const page = await targetPage(user, seen.id, "MONTH", month); return [page.people.map((row) => row.name).sort(), page.teams.map((row) => row.name)]; };
    same(await names(admin), [["Admin", "Asha", "Boss", "Mina", "Ravi"], ["North", "South"]].map((list) => [...list]), "an admin sees everybody");
    same(await names(boss), [["Asha", "Boss", "Ravi"], ["North"]], "a manager sees their own team");
    same(await names(ashaUser), [["Asha"], []], "a person sees their own, not the team's");
    await refused(assertSees(ashaUser, "PERSON", ravi), /can't see this person's targets/, "a colleague's records stay closed");
    await refused(assertSees(ashaUser, "TEAM", north), /can't see this person's targets/, "and so do the team's");
    await assertSees(boss, "TEAM", north);
    const mine = (await myTargets(ashaUser)).find((item) => item.targetId === seen.id)!;
    check(mine.goal === 1 && mine.value > 0 && mine.reached && mine.people === null, `My day shows the own number (${JSON.stringify(mine)})`);
    const bosses = (await myTargets(boss)).find((item) => item.targetId === seen.id)!;
    same([bosses.value, bosses.people], [0, { reached: 2, total: 2 }], "a manager's My day says how their people are doing");
    const behind = await targetRecords(ashaUser, seen.id, "MONTH", month, { kind: "PERSON", id: asha });
    const all1 = await targetRecords(admin, seen.id, "MONTH", month, { kind: "PERSON", id: asha });
    same([all1.total, all1.value, all1.notShown], [mine.value, mine.value, 0], "the records behind a number add up to it");
    check(behind.total === mine.value && behind.records.length + behind.notShown === behind.total && behind.records.every((row) => row.href), "a person's list says how many they can't open any more");
    check(behind.notShown > 0, "a lead handed to somebody else is counted and not listed");
    const report = async (user: any, filters: any = {}) => getMoreReportForTenant(user, "targets", { ...NO_REPORT_FILTERS, ...filters });
    const own = (await report({ ...ashaUser, hasReports: true })) as any;
    check(own.people.length > 0 && own.people.every((row: any) => row.person === "Asha") && own.teams.length === 0, "the report shows a person their own");
    const whole = (await report(admin, { from: month, to: month })) as any;
    check(whole.people.some((row: any) => row.person === "Mina") && whole.teams.some((row: any) => row.team === "North") && whole.people.every((row: any) => row.periodStart === month), "and an admin everybody's, for the dates");
    same(((await report(admin, { ownerIds: [mina] })) as any).people.every((row: any) => row.personId === mina), true, "one person chosen shows them alone");
    const looked2 = await previewTarget(admin, { kind: "READY", metric: "LEADS_CREATED", credit: "THEN" }, month, today);
    check(looked2.total >= mine.value && looked2.people.length >= 2 && looked2.records.length > 0 && looked2.records.length <= 10, "a preview shows the total, people and some records");
    const offered = await targetChoices(admin);
    check(offered.statuses.length >= 4, "the window offers the statuses");
    for (const kind of ["lead", "opportunity", "activity", "task", "case"] as const) { const list = await targetFields(admin, kind); check(list.some((field) => field.date) && list.some((field) => field.operators.length), `${kind}: a date and conditions are offered`); }

    // 15. A month's own number taken away brings the repeating one back; the leaderboard; the report builder.
    await setNumbers(admin, seen.id, [{ periodType: "MONTH", scope: "PERSON", subjectId: ravi, repeats: true, periodStart: month, amount: 7 }]);
    await setNumbers(admin, seen.id, [{ periodType: "MONTH", scope: "PERSON", subjectId: ravi, repeats: false, periodStart: month, amount: 9 }]);
    const ravis = async (start: string) => (await targetNumbers(admin, seen.id, "MONTH", start)).people.find((row) => row.id === ravi)!;
    same([(await ravis(month)).amount, (await ravis(month)).onlyThis, (await ravis(next)).amount], [9, true, 7], "one month's own number");
    await setNumbers(admin, seen.id, [{ periodType: "MONTH", scope: "PERSON", subjectId: ravi, repeats: false, periodStart: month, clear: true }]);
    same([(await ravis(month)).amount, (await ravis(next)).amount], [7, 7], "taken away, the repeating one applies again, also later");
    same((await targetNumbers(admin, seen.id, "MONTH", month)).periods.length, 4, "this month and the coming three can be chosen");

    await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status, "updatedAt") values ($1, $2, 'GAMIFICATION', 'ENABLED', now()) on conflict do nothing`, [randomUUID(), tenantId]).catch(() => undefined);
    same(await getTargetBoard(minaUser, { targetId: seen.id, periodType: null, when: "now" }), null, "a target isn't on the leaderboard until an admin puts it there");
    await q(`update "Target" set "onLeaderboard" = true where id = $1`, [seen.id]);
    const board = (await getTargetBoard(minaUser, { targetId: seen.id, periodType: "WEEK", when: "now" }))!;
    check(board.periodType === "MONTH" && board.entries.length === 5 && board.entries.every((row, index) => index === 0 || row.share <= board.entries[index - 1].share), "then everybody sees the staff by share, largest first");
    check(board.entries.every((row) => !("value" in row) && !("goal" in row)), "the share alone, not the numbers");
    same((await getTargetBoard(minaUser, { targetId: seen.id, periodType: null, when: "now", scope: "TEAM" }))!.entries.map((row) => row.teamName), ["South", "North"], "and the teams");
    same((await getTargetBoard(minaUser, { targetId: seen.id, periodType: null, when: "last" }))!.entries, [], "last month had no numbers");

    const rows = async (user: any, filters: any[] = []) => executeReportQueryForTenant({ ...user, isPlatformAdmin: false }, { root: "target", fields: [{ object: "target", field: "who" }, { object: "target", field: "sharePercent" }, { object: "target", field: "startDate" }], filters: [{ object: "target", field: "target", value: "Seen" }, ...filters] });
    same((await rows(ashaUser)).rows.map((row) => row["target.who"]), ["Asha"], "the report builder shows a person their own result");
    const built = await rows(admin, [{ object: "target", field: "kind", value: "Person" }, { object: "target", field: "startDate", operator: "gte", value: month }]);
    check(built.rows.length === 5 && built.links.every((link) => link?.type === "target" && link.id.startsWith(`${seen.id}?period=MONTH`)), "and an admin everybody's, with a link to each");
    await refused(executeReportQueryForTenant(admin, { root: "target", fields: [{ object: "lead", field: "name" }] }), /can't be combined/, "results can't be mixed with other records");
    await refused(executeReportQueryForTenant(admin, { root: "lead", fields: [{ object: "lead", field: "name" }, { object: "target", field: "value" }] }), /can't be combined/, "nor other records with results");

    console.log(`targets-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    for (let pass = 0; pass < 8; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]).catch(() => undefined);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
