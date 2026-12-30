/**
 * Local-only real-database check of the call, disposition and counsellor reports CP1–CP12
 * (docs/crm/modules/reports-analytics.md; owner decisions of 23 Dec 2026):
 *   - every headline number equals a plain count over the raw rows, worked out here a second way;
 *   - every figure equals the total of the list it opens;
 *   - each audience: counsellor (own), manager through the hierarchy, team role, admin, partner refused;
 *   - Call results and own/team performance give the same call numbers as these reports;
 *   - the workspace's first-response limit: default, custom, refused values, other settings kept,
 *     and the same late count from the report, own performance and the counsellor report;
 *   - phone numbers, notes and added fields follow field rules; closed leads aren't named;
 *   - days are the workspace's; exports have every row.
 * With CALL_REPORTS_TIMING=1 it also times the reports on about 100,000 calls and 50,000 dispositions.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/call-reports-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { writeFileSync } from "fs";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { CALL_LIST_SHOWS, CALL_REPORT_KEYS, callReportDefinition, type CallListName, type CallReportKey } from "../src/lib/call-report-keys";
import { getCurrentUserById } from "../src/lib/repositories/auth-admin-postgres";
import { seedDefaultLeadStatuses } from "../src/lib/repositories/lead-statuses-postgres";
import { getCallReportSettings, updateCallReportSettingsForTenant } from "../src/lib/server/call-report-settings";
import * as inbuilt from "../src/lib/server/inbuilt-reports";
import { getCallReportForFile, getCallReportForTenant, getCallReportOptions, listCallReportRecords, NO_CALL_FILTERS } from "../src/lib/server/reports/calls";
import type { CallReportFilters } from "../src/lib/server/reports/calls/query";
import { addDays, workspaceDay } from "../src/lib/server/reports/period";
import { presentReport } from "../src/lib/report-presentation";
import { NO_REPORT_FILTERS } from "../src/lib/server/report-scope";
import { reportExportSheets } from "../src/lib/server/report-export";
import { getDashboardWidgetDataForTenant } from "../src/lib/server/crm";
import { createReportScheduleForTenant, updateReportScheduleForTenant } from "../src/lib/repositories/report-schedules-postgres";
import { ReportScheduleError, DAY_SUMMARY, sendDaySummaries } from "../src/lib/server/reports/calls/email";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const ZONE = "Asia/Kolkata";
const tenantId = randomUUID();
const otherTenantId = randomUUID(); // a second workspace, whose calls must never be counted
const DAY = 86_400_000;
type Row = Record<string, any>;
const fileRows = (report: Row) => presentReport(report.key, report).tables.find((table) => table.key === "records")?.rows.length;

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = async (sql: string, args: unknown[] = []): Promise<Row[]> => (await pool.query(sql, args)).rows;
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const equal = (actual: unknown, expected: unknown, label: string) => { assert.deepEqual(actual, expected, label); checks++; };
  const near = (actual: unknown, expected: number | null, label: string) => {
    if (expected === null) assert.equal(actual, null, label);
    else assert.ok(typeof actual === "number" && Math.abs(actual - expected) < 0.01 * Math.max(1, Math.abs(expected) / 100), `${label}: ${actual} is not ${expected}`);
    checks++;
  };
  const refused = async (run: () => Promise<unknown>, label: string) => { await assert.rejects(run, label); checks++; };

  try {
    const seeded = await seed(q, { calls: 1500, dispositions: 700, leads: 240 });
    const { users, outcomes, typeIds } = seeded;
    const now = new Date();
    const today = workspaceDay(now, ZONE);
    const dates = { from: addDays(today, -20), to: today };
    const load = async (id: string): Promise<any> => getCurrentUserById(id);
    const viewers: Array<[string, any, string[] | null]> = [
      ["counsellor", await load(users.c1), [users.c1]],
      ["manager through the hierarchy", await load(users.manager), [users.manager, users.c1, users.c2, users.below]],
      ["the manager's manager", await load(users.above), [users.above, users.manager, users.c1, users.c2, users.below]],
      ["team role", await load(users.teamHead), [users.teamHead, users.c1, users.c3]],
      ["admin", await load(users.admin), null],
    ];

    // --- A second way of counting, from the raw rows -----------------------------------------
    const raw = {
      leads: await q(`select id, name, status, source, "ownerId", "createdAt" from "Lead" where "tenantId" = $1`, [tenantId]),
      deals: await q(`select o.id, o."leadId", o."ownerId", o."closedAt", o."createdAt", o."opportunityTypeId", s."isWon" as won from "Opportunity" o join "StageDefinition" s on s.id = o."stageId" where o."tenantId" = $1`, [tenantId]),
      calls: await q(`select id::text as id, "leadId"::text as lead, "opportunityId"::text as deal, "agentId" as person, direction, status, duration, "startedAt" as at, "endedAt" as ended, "fromNumber", "toNumber", metadata ->> 'voiceBotCallId' as bot from "TelephonyCallLog" where "tenantId" = $1`, [tenantId]),
      dispositions: await q(`select id, "leadId" as lead, "opportunityId" as deal, "createdBy" as person, "createdAt" as at, "callLogId"::text as call, "dispositionOutcomeId" as outcome, "callbackAt", "taskId", "interestLevel", "reasonLost" from "CallDisposition" where "tenantId" = $1`, [tenantId]),
      tasks: new Map((await q(`select id, "completedAt" from "Task" where "tenantId" = $1`, [tenantId])).map((row) => [row.id, row.completedAt as Date | null])),
      moves: await q(`select o."leadId" as lead, h."changedAt" as at, f."order" as old, t."order" as new, t."isWon" as won, t."isClosed" as closed from "OpportunityStageHistory" h join "Opportunity" o on o.id = h."opportunityId" join "StageDefinition" f on f.id = h."fromStageId" join "StageDefinition" t on t.id = h."toStageId" where h."tenantId" = $1`, [tenantId]),
      changes: await q(`select "entityId" as lead, "createdAt" as at, before ->> 'status' as old, after ->> 'status' as new from "AuditLog" where "tenantId" = $1 and "entityType" = 'LEAD' and action = 'UPDATE'`, [tenantId]),
    };
    const dealLead = new Map(raw.deals.map((deal) => [deal.id, deal.leadId]));
    for (const row of [...raw.calls, ...raw.dispositions]) row.lead ??= dealLead.get(row.deal) ?? null;
    const parents = new Map((await q(`select id, "parentOutcomeId" as parent from "DispositionOutcome" where "tenantId" = $1`, [tenantId])).map((row) => [row.id, row.parent as string | null]));
    const time = (value: unknown) => (value ? new Date(value as string).getTime() : 0);
    const day = (value: unknown) => workspaceDay(value as Date, ZONE);
    const incoming = (call: Row) => call.direction.toUpperCase() === "INBOUND";
    const connected = (call: Row) => call.status === "completed" && call.duration > 0;
    const finished = (call: Row) => ["completed", "missed", "no-answer", "failed", "busy", "voicemail"].includes(call.status);
    const disposed = new Set(raw.dispositions.map((row) => row.call).filter(Boolean));
    const personCalls = raw.calls.filter((call) => !call.bot);
    const contacts = new Map<string, Array<{ at: number; noted: boolean }>>();
    const callsByLead = Map.groupBy(personCalls.filter((call) => call.lead), (call) => call.lead as string);
    for (const call of personCalls) if (call.lead && (connected(call) || !incoming(call))) contacts.set(call.lead, [...(contacts.get(call.lead) ?? []), { at: time(call.at), noted: false }]);
    for (const row of raw.dispositions) if (row.lead) contacts.set(row.lead, [...(contacts.get(row.lead) ?? []), { at: time(row.at), noted: true }]);
    const promise = (row: Row, minutes = 30, asOf = now) => {
      const kept = (contacts.get(row.lead) ?? []).filter((contact) => contact.at > time(row.at) && (contact.noted || day(new Date(contact.at)) >= day(row.callbackAt))).map((contact) => contact.at);
      const task = row.taskId ? raw.tasks.get(row.taskId) : null;
      if (task) kept.push(time(task));
      const done = kept.length ? Math.min(...kept) : null;
      const limit = time(row.callbackAt) + minutes * 60_000;
      return done !== null ? (done <= limit ? "ON_TIME" : "LATE") : asOf.getTime() > limit ? "MISSED" : "UPCOMING";
    };
    const promises = Map.groupBy(raw.dispositions.filter((row) => row.callbackAt && row.lead), (row) => row.lead as string);
    const limitOf: Record<string, number> = { NEW: 1, CONTACTED: 3, QUALIFIED: 3 };
    const isOpen = (lead: Row) => lead.status in limitOf;

    for (const [label, user, people] of viewers) {
      const sees = (person: string | null) => !people || (!!person && people.includes(person));
      const openLead = new Set(raw.leads.filter((lead) => sees(lead.ownerId)).map((lead) => lead.id));
      const openDeal = new Set(raw.deals.filter((deal) => sees(deal.ownerId)).map((deal) => deal.id));
      const mine = (row: Row) => sees(row.person) || (!row.person && (openLead.has(row.lead) || openDeal.has(row.deal)));
      const inDates = (value: unknown) => day(value) >= dates.from && day(value) <= dates.to;
      const calls = personCalls.filter((call) => mine(call) && inDates(call.at));
      const dispositions = raw.dispositions.filter((row) => mine(row) && inDates(row.at));
      const due = raw.dispositions.filter((row) => row.callbackAt && mine(row) && inDates(row.callbackAt)).map((row) => promise(row));
      const count = (list: unknown[], test: (row: any) => unknown) => list.filter(test).length;
      const filters: CallReportFilters = { ...NO_CALL_FILTERS, ...dates };
      const report = (key: CallReportKey, extra: Partial<CallReportFilters> = {}): Promise<any> => getCallReportForTenant(user, key, { ...filters, ...extra }, now);
      const callFigures = {
        calls: calls.length, made: count(calls, (call) => !incoming(call)), received: count(calls, incoming), finished: count(calls, finished), connected: count(calls, connected),
        good: count(calls, (call) => connected(call) && call.duration >= 60), talkSeconds: calls.filter(connected).reduce((total, call) => total + call.duration, 0),
        leadsCalled: new Set(calls.filter((call) => !incoming(call) && call.lead).map((call) => call.lead)).size, undisposed: count(calls, (call) => connected(call) && !disposed.has(call.id)),
      };
      const dispositionFigures = { dispositions: dispositions.length, linked: count(dispositions, (row) => row.call), unlinked: count(dispositions, (row) => !row.call), followUpsSet: count(dispositions, (row) => row.callbackAt) };
      const dueFigures = { due: due.length, done: count(due, (state) => state === "ON_TIME" || state === "LATE"), onTime: count(due, (state) => state === "ON_TIME"), late: count(due, (state) => state === "LATE"), missed: count(due, (state) => state === "MISSED"), upcoming: count(due, (state) => state === "UPCOMING") };
      const pick = (row: Row, like: Row) => Object.fromEntries(Object.keys(like).map((name) => [name, row[name]]));
      const has = (actual: Row, expected: Row, what: string) => equal(pick(actual, expected), expected, `${label}: ${what}`);

      // CP1
      const cp1 = await report("counsellor_day_summary");
      has(cp1.totals, { ...callFigures, ...dispositionFigures, ...dueFigures }, "CP1 totals");
      for (const name of Object.keys({ ...callFigures, ...dispositionFigures, ...dueFigures })) if (name !== "leadsCalled") {
        equal(cp1.people.reduce((total: number, row: Row) => total + row[name], 0), cp1.totals[name], `${label}: CP1 ${name} adds up over people`);
        equal(cp1.days.reduce((total: number, row: Row) => total + row[name], 0), cp1.totals[name], `${label}: CP1 ${name} adds up over days`);
      }
      for (const row of cp1.people.filter((item: Row) => item.personId)) {
        const own = calls.filter((call) => call.person === row.personId);
        has(row, { calls: own.length, connected: count(own, connected), dispositions: count(dispositions, (item) => item.person === row.personId) }, `CP1 ${row.person}`);
        // Working time: each day from the first call or disposition to the end of the last one.
        const work = [...own.filter((call) => connected(call) || !incoming(call)).map((call) => ({ day: day(call.at), from: time(call.at), to: Math.max(time(call.ended), time(call.at) + (call.duration ?? 0) * 1000) })),
          ...dispositions.filter((item) => item.person === row.personId).map((item) => ({ day: day(item.at), from: time(item.at), to: time(item.at) }))];
        let [seconds, gap] = [0, 0];
        for (const shift of Map.groupBy(work, (item) => item.day).values()) {
          shift.sort((a, b) => a.from - b.from || a.to - b.to);
          seconds += (Math.max(...shift.map((item) => item.to)) - shift[0].from) / 1000;
          let end = shift[0].to;
          for (const item of shift.slice(1)) { gap = Math.max(gap, (item.from - end) / 1000); end = Math.max(end, item.to); }
        }
        if (work.length) { near(row.workSeconds, seconds, `${label}: CP1 working time of ${row.person}`); near(row.longestGapSeconds ?? 0, gap, `${label}: CP1 longest gap of ${row.person}`); }
      }

      // CP2
      const cp2 = await report("counsellor_performance");
      has(cp2.totals, { ...callFigures, ...dispositionFigures, ...dueFigures }, "CP2 totals");
      const before = { from: addDays(dates.from, -21), to: addDays(dates.from, -1) };
      equal(cp2.previousPeriod, before, `${label}: CP2 compares with the 21 days before`);
      equal(cp2.totals.previousCalls, count(personCalls, (call) => mine(call) && day(call.at) >= before.from && day(call.at) <= before.to), `${label}: CP2 calls in the period before`);
      equal(cp2.average === null, label === "counsellor", `${label}: only managers see the average`);
      const closed = raw.deals.filter((deal) => sees(deal.ownerId) && deal.closedAt && inDates(deal.closedAt));
      has(cp2.totals, { won: count(closed, (deal) => deal.won), lost: count(closed, (deal) => !deal.won) }, "CP2 won and lost");
      const order: Record<string, number> = { NEW: 1, CONTACTED: 2, QUALIFIED: 3 };
      const forward = [...raw.moves.filter((move) => move.won || (!move.closed && move.old < move.new)), ...raw.changes.filter((move) => move.new === "CONVERTED" || (order[move.old] && order[move.old] < order[move.new]))];
      const lost = [...raw.moves.filter((move) => move.closed && !move.won), ...raw.changes.filter((move) => move.new === "LOST")];
      const won = [...raw.moves.filter((move) => move.won), ...raw.changes.filter((move) => move.new === "CONVERTED")];
      equal(cp2.totals.movedForward, new Set(forward.filter((move) => openLead.has(move.lead) && inDates(move.at)).map((move) => move.lead)).size, `${label}: CP2 leads moved forward`);

      // CP3 and CP6 are the lists themselves; CP4 counts calls made unless asked otherwise.
      has((await report("call_log")).totals, callFigures, "CP3 totals");
      has((await report("disposition_log")).totals, dispositionFigures, "CP6 totals");
      const cp4 = await report("calls_by_hour");
      const made = calls.filter((call) => !incoming(call));
      equal(cp4.totals.calls, made.length, `${label}: CP4 counts calls made`);
      for (const row of cp4.hours) equal([row.calls, row.connected], [count(made, (call) => new Date(time(call.at) + 5.5 * 3600_000).getUTCHours() === row.hour), count(made, (call) => connected(call) && new Date(time(call.at) + 5.5 * 3600_000).getUTCHours() === row.hour)], `${label}: CP4 at ${row.hour}`);
      for (const part of ["hours", "weekdays", "cells"]) equal(cp4[part].reduce((total: number, row: Row) => total + row.calls, 0), made.length, `${label}: CP4 ${part} add up`);

      // CP5
      const cp5 = await report("disposition_summary");
      const top = (outcome: string | null) => (outcome ? parents.get(outcome) ?? outcome : null);
      for (const row of cp5.outcomes) equal(row.count, count(dispositions, (item) => top(item.outcome) === row.outcomeId), `${label}: CP5 ${row.outcome}`);
      for (const row of cp5.subOutcomes) equal(row.count, count(dispositions, (item) => item.outcome === row.subOutcomeId), `${label}: CP5 ${row.outcome}: ${row.subOutcome}`);
      for (const part of ["outcomes", "people", "sources", "types"]) equal(cp5[part].reduce((total: number, row: Row) => total + row.count, 0), dispositions.length, `${label}: CP5 ${part} add up`);
      equal(cp5.interest.map((row: Row) => row.count), ["HOT", "WARM", "COLD"].map((level) => count(dispositions, (row) => row.interestLevel === level)).filter(Boolean), `${label}: CP5 interest`);
      equal(cp5.lostReasons.reduce((total: number, row: Row) => total + row.count, 0), count(dispositions, (row) => row.reasonLost), `${label}: CP5 lost reasons`);

      // CP7
      has((await report("call_disposition_gaps")).totals, { connected: callFigures.connected, undisposed: callFigures.undisposed, unlinked: dispositionFigures.unlinked }, "CP7 totals");

      // CP8: now, whatever the dates
      const cp8 = await report("lead_coverage");
      const owned = raw.leads.filter((lead) => openLead.has(lead.id) && isOpen(lead));
      const facts = owned.map((lead) => {
        const touched = (contacts.get(lead.id) ?? []).map((contact) => contact.at);
        const own = promises.get(lead.id) ?? [];
        // Still to come and still open: a promise the next disposition replaced no longer counts.
        const later = own.some((row) => time(row.callbackAt) > now.getTime() && promise(row) === "UPCOMING");
        const broken = own.some((row) => promise(row) === "MISSED");
        const last = touched.length ? Math.max(...touched) : null;
        const tried = (callsByLead.get(lead.id) ?? []);
        return { never: last === null, unreached: count(tried, (call) => !incoming(call)) > 0 && !tried.some(connected), overdue: last !== null && !later && (broken || addDays(day(new Date(last)), limitOf[lead.status]) < today), broken: broken && !later };
      });
      has(cp8.totals, { leads: owned.length, neverCalled: count(facts, (fact) => fact.never), neverConnected: count(facts, (fact) => fact.unreached), notFollowedUp: count(facts, (fact) => fact.overdue), callbackMissed: count(facts, (fact) => fact.broken) }, "CP8 totals");
      equal(cp8.ignored, ["dates"], `${label}: CP8 says the dates don't apply`);

      // CP9
      const cp9 = await report("call_attempts");
      const tries = raw.leads.filter((lead) => openLead.has(lead.id)).flatMap((lead) => {
        const own = (callsByLead.get(lead.id) ?? []);
        const first = Math.min(...own.filter((call) => !incoming(call)).map((call) => time(call.at)));
        const reached = Math.min(...own.filter(connected).map((call) => time(call.at)));
        if (!Number.isFinite(first) || first > reached || !inDates(new Date(first))) return [];
        const later = (promises.get(lead.id) ?? []).some((row) => time(row.callbackAt) > now.getTime() && promise(row) === "UPCOMING");
        const last = Math.max(...(contacts.get(lead.id) ?? []).map((contact) => contact.at));
        return [{ attempts: count(own, (call) => !incoming(call) && time(call.at) <= reached), state: Number.isFinite(reached) ? "reached" : !later && (!isOpen(lead) || addDays(day(new Date(last)), limitOf[lead.status]) < today) ? "given_up" : "trying" }];
      });
      has(cp9.totals, { leads: tries.length, reached: count(tries, (row) => row.state === "reached"), givenUp: count(tries, (row) => row.state === "given_up"), trying: count(tries, (row) => row.state === "trying") }, "CP9 totals");
      for (const row of cp9.buckets) equal(row.leads, count(tries, (item) => Math.min(item.attempts, 6) === row.attempts), `${label}: CP9 after ${row.attempts}`);

      // CP10
      has((await report("callback_follow_up")).totals, dueFigures, "CP10 totals");

      // CP11
      const cp11 = await report("missed_calls");
      const unanswered = calls.filter((call) => incoming(call) && finished(call) && call.status !== "completed").map((call) => {
        const next = personCalls.filter((other) => time(other.at) > time(call.at) && ((call.lead && other.lead === call.lead) || (call.fromNumber && (incoming(other) ? other.fromNumber : other.toNumber) === call.fromNumber)));
        const back = Math.min(...next.filter((other) => !incoming(other)).map((other) => time(other.at)));
        const through = Math.min(...next.filter((other) => incoming(other) && connected(other)).map((other) => time(other.at)));
        return Number.isFinite(back) && back <= through ? "back" : Number.isFinite(through) ? "through" : "waiting";
      });
      has(cp11.totals, { missedCalls: unanswered.length, calledBack: count(unanswered, (state) => state === "back"), gotThrough: count(unanswered, (state) => state === "through"), waiting: count(unanswered, (state) => state === "waiting") }, "CP11 totals");

      // CP12
      const cp12 = await report("disposition_results");
      const firsts = new Map<string, Row>();
      for (const row of [...dispositions].sort((a, b) => time(a.at) - time(b.at))) if (row.outcome && row.lead && openLead.has(row.lead)) { const key = `${top(row.outcome)}:${row.lead}`; if (!firsts.has(key)) firsts.set(key, row); }
      const after = (moves: Row[], row: Row, minutes = 0) => moves.some((move) => move.lead === row.lead && (minutes ? time(move.at) > time(row.at) + minutes * 60_000 : time(move.at) >= time(row.at)));
      const given = [...firsts.values()];
      has(cp12.totals, { leads: given.length, moved: count(given, (row) => after(forward, row, 1)), won: count(given, (row) => after(won, row)), lost: count(given, (row) => after(lost, row)) }, "CP12 totals");

      // Every figure opens a list with the same total, whoever asks and for one person and one day.
      const oneDay = { from: dates.to, to: dates.to };
      const person = people?.at(-1) ?? users.c2;
      for (const extra of [{}, { ownerIds: [person] }, oneDay, { source: "Website" }, { typeId: typeIds[0] }, { teamId: seeded.teams.a }] as Array<Partial<CallReportFilters>>) {
        const list = async (key: CallReportKey, name: CallListName, show: string) => (await listCallReportRecords(user, key, { ...filters, ...extra }, { list: name, show }, now)).total;
        const [day1, over, attempt, cover, back, rang, result] = await Promise.all([report("counsellor_day_summary", extra), report("call_disposition_gaps", extra), report("call_attempts", extra), report("lead_coverage", extra), report("callback_follow_up", extra), report("missed_calls", extra), report("disposition_results", extra)]);
        const expected: Array<[CallReportKey, CallListName, string, number]> = [
          ["counsellor_day_summary", "calls", "all", day1.totals.calls], ["counsellor_day_summary", "calls", "made", day1.totals.made], ["counsellor_day_summary", "calls", "received", day1.totals.received], ["counsellor_day_summary", "calls", "connected", day1.totals.connected], ["counsellor_day_summary", "calls", "good", day1.totals.good],
          ["counsellor_day_summary", "calls", "not_connected", day1.totals.finished - day1.totals.connected], ["call_disposition_gaps", "calls", "without_disposition", over.totals.undisposed], ["call_disposition_gaps", "dispositions", "unlinked", over.totals.unlinked],
          ["counsellor_day_summary", "dispositions", "all", day1.totals.dispositions], ["counsellor_day_summary", "dispositions", "follow_up", day1.totals.followUpsSet],
          ["callback_follow_up", "callbacks", "all", back.totals.due], ["callback_follow_up", "callbacks", "on_time", back.totals.onTime], ["callback_follow_up", "callbacks", "late", back.totals.late], ["callback_follow_up", "callbacks", "missed", back.totals.missed], ["callback_follow_up", "callbacks", "upcoming", back.totals.upcoming],
          ["lead_coverage", "coverage", "all", cover.totals.leads], ["lead_coverage", "coverage", "never_called", cover.totals.neverCalled], ["lead_coverage", "coverage", "never_connected", cover.totals.neverConnected], ["lead_coverage", "coverage", "not_followed_up", cover.totals.notFollowedUp], ["lead_coverage", "coverage", "callback_missed", cover.totals.callbackMissed],
          ["call_attempts", "attempts", "all", attempt.totals.leads], ["call_attempts", "attempts", "reached", attempt.totals.reached], ["call_attempts", "attempts", "given_up", attempt.totals.givenUp], ["call_attempts", "attempts", "trying", attempt.totals.trying],
          ["missed_calls", "missed", "all", rang.totals.missedCalls], ["missed_calls", "missed", "called_back", rang.totals.calledBack], ["missed_calls", "missed", "got_through", rang.totals.gotThrough], ["missed_calls", "missed", "waiting", rang.totals.waiting],
          ["disposition_results", "results", "all", result.totals.leads], ["disposition_results", "results", "moved", result.totals.moved], ["disposition_results", "results", "won", result.totals.won], ["disposition_results", "results", "lost", result.totals.lost],
        ];
        const totals = await Promise.all(expected.map(([key, name, show]) => list(key, name, show)));
        expected.forEach(([key, name, show, figure], index) => equal(totals[index], figure, `${label}: ${key} ${name}/${show} lists what the figure counts (${JSON.stringify(extra)})`));
      }

      // Drill-down of the hour and attempt rows
      const hour = cp4.hours[0];
      equal((await listCallReportRecords(user, "calls_by_hour", { ...filters, hour: hour.hour }, {}, now)).total, hour.calls, `${label}: CP4 hour opens its calls`);
      if (cp9.buckets[0]) equal((await listCallReportRecords(user, "call_attempts", { ...filters, attempts: cp9.buckets[0].attempts }, {}, now)).total, cp9.buckets[0].leads, `${label}: CP9 row opens its leads`);
      equal((await listCallReportRecords(user, "disposition_log", { ...filters, outcomeId: outcomes.interested }, {}, now)).total, count(dispositions, (row) => top(row.outcome) === outcomes.interested), `${label}: an outcome includes its sub-outcomes`);

      // Pages follow on without gaps or repeats, and the export has every row.
      const pages: string[] = [];
      for (let page = 1; pages.length < calls.length; page++) { const part = await listCallReportRecords(user, "call_log", filters, { page, pageSize: 100 }, now); if (!part.rows.length) break; pages.push(...part.rows.map((row) => row.id)); }
      equal([...pages].sort(), calls.map((call) => call.id).sort(), `${label}: the pages of the call log are exactly the calls`);
      equal(fileRows(await getCallReportForFile(user, "call_log", new URLSearchParams(dates), now)), calls.length, `${label}: the call log exports every call`);
      equal(fileRows(await getCallReportForFile(user, "disposition_log", new URLSearchParams(dates), now)), dispositions.length, `${label}: the disposition log exports every disposition`);

      // One rule everywhere: Call results and own/team performance.
      const reportFilters = { ...NO_REPORT_FILTERS, ...dates };
      const telephony: any = await inbuilt.getTelephonyCallPerformanceReportForTenant(user, reportFilters);
      equal([telephony.totals.totalCalls, telephony.totals.answered, telephony.totals.goodConversations, telephony.totals.totalTalkTimeSeconds], [callFigures.calls, callFigures.connected, callFigures.good, callFigures.talkSeconds], `${label}: Call results agrees`);
      equal(telephony.totals.botCalls > 0, label === "admin" || telephony.totals.botCalls > 0, `${label}: voice bot calls are shown apart`);
      const reps: any = await inbuilt.getRepPerformanceReportForTenant(user, reportFilters);
      for (const row of reps.rows) {
        const own = calls.filter((call) => (call.person ?? "unassigned") === row.repId);
        equal([row.callsCreated, row.connectedCalls, row.dispositions], [own.length, count(own, connected), count(dispositions, (item) => (item.person ?? "unassigned") === row.repId)], `${label}: performance of ${row.repName} agrees`);
      }
      const sla: any = await inbuilt.getSlaResponseBreachReportForTenant(user, undefined, reportFilters);
      equal(sla.thresholdMinutes, 120, `${label}: a new workspace's first response is late after 2 hours`);
      equal([reps.rows.reduce((total: number, row: Row) => total + row.lateFirstResponses, 0), cp2.totals.lateFirstResponses], [sla.totals.responseBreaches, sla.totals.responseBreaches], `${label}: late first responses are the same in three reports`);
    }

    // --- Follow-up limits count working days: a team's own, else the workspace's, else every day ---
    // Counted one day at a time, on each day of a week, so every day off is met.
    const owner = await load(users.admin);
    const teamIds = Object.fromEntries((await q(`select name, id from "Team" where "tenantId" = $1`, [tenantId])).map((row) => [row.name, row.id]));
    const teamDays = (days: number[]) => q(`update "Team" set "workingHours" = $2 where id = $1`, [teamIds["Team A"], JSON.stringify({ days, start: "09:00", end: "19:00" })]);
    const inTeamA = new Set([users.c1, users.c3, users.teamHead]);
    const wentLate: number[] = [];
    for (const [basis, workspace, team] of [["EVERY_DAY", null, []], ["WORKING_DAYS", [1, 2, 3, 4, 5, 6], []], ["MIXED", null, [1, 2, 3]], ["WORKING_DAYS", [1, 2, 3, 4, 5], [0, 6]]] as Array<[string, number[] | null, number[]]>) {
      await updateCallReportSettingsForTenant(owner, { workingHours: workspace && { days: workspace, start: "09:30", end: "18:30" } });
      await teamDays(team);
      let lateLeads = 0;
      for (let ahead = 0; ahead < 7; ahead += 1) {
        const asOf = new Date(now.getTime() + ahead * DAY);
        const on = workspaceDay(asOf, ZONE);
        const passed = (lead: Row) => {
          const works = inTeamA.has(lead.ownerId) ? team : workspace ?? [];
          let worked = 0;
          for (let next = addDays(day(new Date(Math.max(...contacts.get(lead.id)!.map((contact) => contact.at)))), 1); next <= on; next = addDays(next, 1)) if (!works.length || works.includes(new Date(`${next}T00:00:00Z`).getUTCDay())) worked += 1;
          return worked > limitOf[lead.status];
        };
        const waits = (lead: Row) => (promises.get(lead.id) ?? []).some((row) => time(row.callbackAt) > asOf.getTime() && promise(row, 30, asOf) === "UPCOMING");
        const late = raw.leads.filter((lead) => isOpen(lead) && contacts.has(lead.id) && !waits(lead) && ((promises.get(lead.id) ?? []).some((row) => promise(row, 30, asOf) === "MISSED") || passed(lead))).length;
        const [cover, tried]: any[] = await Promise.all([getCallReportForTenant(owner, "lead_coverage", NO_CALL_FILTERS, asOf), getCallReportForTenant(owner, "call_attempts", NO_CALL_FILTERS, asOf)]);
        const givenUp = raw.leads.filter((lead) => {
          const own = callsByLead.get(lead.id) ?? [];
          return own.some((call) => !incoming(call)) && !own.some(connected) && !waits(lead) && (!isOpen(lead) || passed(lead));
        }).length;
        const name = `${basis.toLowerCase()} ${JSON.stringify([workspace, team])} on ${on}`;
        equal([cover.followUpDays, cover.totals.notFollowedUp, tried.followUpDays, tried.totals.givenUp], [basis, late, basis, givenUp], `follow-up limits, ${name}`);
        equal((await listCallReportRecords(owner, "lead_coverage", NO_CALL_FILTERS, { list: "coverage", show: "not_followed_up" }, asOf)).total, late, `and their list, ${name}`);
        lateLeads += late;
      }
      wentLate.push(lateLeads);
    }
    // On some weekdays one of the choices leaves as many as before, never more.
    check(wentLate.slice(1).every((count) => count <= wentLate[0]) && wentLate.some((count) => count < wentLate[0]), `days off leave fewer leads late (${wentLate.join(", ")})`);
    await updateCallReportSettingsForTenant(owner, { workingHours: null });
    await teamDays([]);
    await q(`delete from "AuditLog" where "tenantId" = $1 and "entityType" = 'CALL_REPORT_SETTINGS'`, [tenantId]);

    // --- Who gets in ---------------------------------------------------------------------------
    const partner = await load(users.partner);
    for (const key of CALL_REPORT_KEYS) {
      await refused(() => getCallReportForTenant(partner, key), `partner: ${key} refused`);
      await refused(() => listCallReportRecords(partner, key, NO_CALL_FILTERS), `partner: ${key} list refused`);
      await refused(() => getCallReportForFile(partner, key, new URLSearchParams()), `partner: ${key} export refused`);
    }
    await refused(() => getCallReportOptions(partner), "partner: filter choices refused");
    const counsellor = viewers[0][1];
    const other = { ...NO_CALL_FILTERS, ownerIds: [users.c2] };
    for (const key of CALL_REPORT_KEYS) for (const list of callReportDefinition(key).lists) equal((await listCallReportRecords(counsellor, key, other, { list }, now)).total, 0, `counsellor: ${key} ${list} of a colleague is empty`);

    // --- Field rules ---------------------------------------------------------------------------
    const plain = await listCallReportRecords(counsellor, "call_log", NO_CALL_FILTERS, { pageSize: 100 }, now);
    check(plain.columns.some((column) => column.key === "number") && plain.rows.some((row) => row.cells.number), "a counsellor sees numbers");
    check(plain.rows.some((row) => row.cells.lead === "A lead you can't open" && !row.href && row.cells.number === null), "their call on a lead that moved away is counted, but the lead isn't named");
    check(plain.rows.some((row) => row.recording) && plain.rows.every((row) => !row.recording || row.cells.result === "Connected"), "an answered call with a recording says so; a call nobody answered never does");
    check(!JSON.stringify(plain).includes("recording.invalid"), "never the recording's address");
    const hidden = await load(users.hidden);
    const masked = await listCallReportRecords(hidden, "call_log", NO_CALL_FILTERS, { pageSize: 100 }, now);
    check(masked.rows.length > 0 && !masked.columns.some((column) => column.key === "number") && !JSON.stringify(masked).includes("+91"), "phone numbers stay hidden");
    const notes = await listCallReportRecords(hidden, "disposition_log", NO_CALL_FILTERS, { pageSize: 100 }, now);
    check(notes.rows.some((row) => row.cells.notes === "Spoke about fees") && !JSON.stringify(notes).includes("+91"), "number lines are taken out of notes");
    check(!notes.columns.some((column) => column.label === "City") && notes.columns.some((column) => column.label === "Budget"), "an added field that fills a hidden lead field is hidden; another isn't");
    check(!!(await listCallReportRecords(counsellor, "disposition_log", NO_CALL_FILTERS, { pageSize: 100 }, now)).columns.some((column) => column.label === "City"), "others see it");
    check((await getCallReportOptions(hidden)).sources === null && (await getCallReportForTenant(hidden, "disposition_summary", NO_CALL_FILTERS, now) as any).sources === null, "a hidden source isn't offered or counted by");
    check((await getCallReportForTenant(hidden, "call_log", { ...NO_CALL_FILTERS, source: "Website" }, now)).ignored.includes("source"), "a filter on a hidden source is dropped and named");

    // --- Settings ------------------------------------------------------------------------------
    const admin = await load(users.admin);
    const span = { ...NO_REPORT_FILTERS, ...dates };
    const late = async (hours?: number) => ((await inbuilt.getSlaResponseBreachReportForTenant(admin, hours, span)) as any).totals.responseBreaches as number;
    const [lateBefore, lateBeforeHalf] = [await late(), await late(0.5)];
    // Three new leads of someone without working hours, first called after 60, 120 and 121 minutes.
    for (const minutes of [60, 120, 121]) {
      const id = randomUUID();
      const created = new Date(Date.now() - 5 * DAY);
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, "ownerId", "createdAt", "updatedAt") values ($1, $2, (select id from "ObjectDefinition" where "tenantId" = $2 and name = 'lead' limit 1), 'Limit lead', 'NEW', $3, $4, now())`, [id, tenantId, users.c2, created]);
      await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, "agentId", "leadId", "startedAt") values (gen_random_uuid(), $1, 'plivo', $2, 'OUTBOUND', 'no-answer', $3, $4, $5)`, [tenantId, id, users.c2, id, new Date(created.getTime() + minutes * 60_000)]);
    }
    equal([await late() - lateBefore, await late(0.5) - lateBeforeHalf], [1, 3], "exactly on the limit is in time, a minute over is late");
    await updateCallReportSettingsForTenant(admin, { firstResponseMinutes: 30, goodConversationSeconds: 120, followUpDays: { NEW: 5 } });
    const flags = (await q(`select "featureFlags" as flags from "TenantConfig" where "tenantId" = $1`, [tenantId]))[0].flags;
    equal([flags.keepMe, flags.timezone ?? flags.timeZone], [{ on: true }, ZONE], "saving the limits keeps every other setting");
    equal((await getCallReportSettings(tenantId)).firstResponseMinutes, 30, "a custom first-response limit is kept");
    const shorter: any = await inbuilt.getSlaResponseBreachReportForTenant(admin, undefined, span);
    const longer: any = await inbuilt.getSlaResponseBreachReportForTenant(admin, 2, span);
    equal([shorter.thresholdMinutes, longer.thresholdMinutes], [30, 120], "the workspace's limit is used unless this run brings its own");
    check(shorter.totals.responseBreaches > longer.totals.responseBreaches, "a shorter limit finds more late responses");
    equal((await getCallReportForTenant(admin, "counsellor_performance", { ...NO_CALL_FILTERS, ...dates }, now) as any).totals.lateFirstResponses, shorter.totals.responseBreaches, "the counsellor report follows the new limit");
    for (const bad of [{ firstResponseMinutes: 45 }, { firstResponseMinutes: 0 }, { firstResponseMinutes: 99_999 }, { goodConversationSeconds: 0 }, { callbackMinutes: -1 }, { callbackMinutes: 1441 }, { followUpDays: { NEW: 0 } }, { followUpDays: { NOT_A_STAGE: 3 } }, null]) await refused(() => updateCallReportSettingsForTenant(admin, bad), `refused: ${JSON.stringify(bad)}`);
    const good: any = await getCallReportForTenant(admin, "call_log", { ...NO_CALL_FILTERS, ...dates }, now);
    equal(good.totals.good, personCalls.filter((call) => connected(call) && call.duration >= 120 && day(call.at) >= dates.from && day(call.at) <= dates.to).length, "a good conversation follows the setting");
    equal((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" = 'CALL_REPORT_SETTINGS'`, [tenantId]))[0].n, 1, "the change is in the audit log, once");

    // --- When a promised callback is on time: the workspace's own minutes -------------------------
    const followUps = raw.dispositions.filter((row) => row.callbackAt && day(row.callbackAt) >= dates.from && day(row.callbackAt) <= dates.to);
    const onTime: number[] = [];
    for (const minutes of [0, 30, 240, 1440]) {
      await updateCallReportSettingsForTenant(admin, { callbackMinutes: minutes });
      const states = followUps.map((row) => promise(row, minutes));
      const of = (state: string) => states.filter((item) => item === state).length;
      const kept: any = await getCallReportForTenant(admin, "callback_follow_up", { ...NO_CALL_FILTERS, ...dates }, now);
      equal([kept.callbackMinutes, kept.totals.due, kept.totals.onTime, kept.totals.late, kept.totals.missed, kept.totals.upcoming], [minutes, states.length, of("ON_TIME"), of("LATE"), of("MISSED"), of("UPCOMING")], `a callback limit of ${minutes} minutes`);
      const late = await listCallReportRecords(admin, "callback_follow_up", { ...NO_CALL_FILTERS, ...dates }, { list: "callbacks", show: "late" }, now);
      equal(late.total, of("LATE"), `and its list of late callbacks`);
      onTime.push(kept.totals.onTime);
    }
    check(onTime[0] < onTime[3], "a longer limit finds more callbacks on time");
    await updateCallReportSettingsForTenant(admin, { callbackMinutes: 30 });

    // --- One limit everywhere: the report, its widget and its file -------------------------------
    const widget = async (config: object) => {
      const id = randomUUID();
      await q(`insert into "DashboardWidget" (id, "tenantId", "userId", title, type, config, "updatedAt") values ($1, $2, $3, 'Late', 'STAT', $4, now())`, [id, tenantId, admin.id, JSON.stringify({ reportKey: "sla_response_breaches", metric: "responseBreaches", ...config })]);
      return getDashboardWidgetDataForTenant(admin, id);
    };
    const fileLate = async () => (await reportExportSheets(admin, "sla_response_breaches", {}, ZONE, "data")).sheets[0].rows.reduce((total, row) => total + Number(row["Late or no first response"]), 0);
    const lateCounts: number[] = [];
    for (const minutes of [30, 120, 600]) {
      await updateCallReportSettingsForTenant(admin, { firstResponseMinutes: minutes });
      const inReport = ((await inbuilt.getSlaResponseBreachReportForTenant(admin)) as any).totals.responseBreaches as number;
      equal([await widget({}), await widget({ thresholdHours: 24 }), await fileLate()], [inReport, inReport, inReport], `a limit of ${minutes} minutes gives one late count in the report, its widget and its file`);
      lateCounts.push(inReport);
    }
    check(lateCounts[0] > lateCounts[1] && lateCounts[1] > lateCounts[2], "and the count follows the limit");

    // --- Working hours for reports: a team's own, else the workspace's, else day and night --------
    await updateCallReportSettingsForTenant(admin, { firstResponseMinutes: 120 });
    const monday = Array.from({ length: 7 }, (_, index) => addDays(today, -8 - index)).find((on) => new Date(`${on}T00:00:00Z`).getUTCDay() === 1)!;
    const night = new Map<string, string>();
    for (const [name, owner] of [["team with hours", users.c1], ["team without hours", users.c2], ["no team", users.below], ["no owner", null]] as const) {
      const id = randomUUID();
      night.set(name, id);
      // Monday 23:00, first called on Tuesday at 09:45.
      await q(`insert into "Lead" (id, "tenantId", "objectId", name, status, source, "ownerId", "createdAt", "updatedAt") values ($1, $2, (select id from "ObjectDefinition" where "tenantId" = $2 and name = 'lead' limit 1), 'Night lead', 'NEW', 'Night', $3, $4, now())`, [id, tenantId, owner, `${monday}T23:00:00+05:30`]);
      await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, "agentId", "leadId", "startedAt") values (gen_random_uuid(), $1, 'plivo', $2, 'OUTBOUND', 'no-answer', $3, $4, $5)`, [tenantId, id, owner ?? users.c3, id, `${addDays(monday, 1)}T09:45:00+05:30`]);
    }
    const nightly = async () => {
      const own: any = await getCallReportForTenant(admin, "counsellor_performance", { ...NO_CALL_FILTERS, from: monday, to: monday, source: "Night" }, now);
      return [own.totals.lateFirstResponses, Math.round(own.totals.firstResponseMinutes * 4), own.firstResponse.basis, own.firstResponse.workspaceHours];
    };
    // Team A opens at 09:00: 45 minutes. The other three waited 645 by the clock, or 15 from 09:30.
    equal(await nightly(), [3, 45 + 3 * 645, "MIXED", false], "without workspace hours, a night lead counts day and night");
    const lateAll = async () => ((await inbuilt.getSlaResponseBreachReportForTenant(admin, undefined, { ...NO_REPORT_FILTERS, from: monday, to: monday })) as any).totals.responseBreaches as number;
    const lateClock = await lateAll();
    await updateCallReportSettingsForTenant(admin, { workingHours: { days: [1, 2, 3, 4, 5, 6], start: "09:30", end: "18:30" } });
    equal(await nightly(), [0, 45 + 3 * 15, "WORKING_HOURS", true], "with them, each waited 15 minutes and none is late; the team with its own hours keeps those");
    check((await lateAll()) <= lateClock - 3, "the late responses report uses the same hours");
    equal((await q(`select "featureFlags" -> 'keepMe' as kept from "TenantConfig" where "tenantId" = $1`, [tenantId]))[0].kept, { on: true }, "saving them keeps every other setting");
    await refused(() => updateCallReportSettingsForTenant(admin, { workingHours: { days: [1], start: "09:30", end: "09:30" } }), "hours that start and end at once are refused");
    await updateCallReportSettingsForTenant(admin, { workingHours: null });
    equal(await nightly(), [3, 45 + 3 * 645, "MIXED", false], "clearing them goes back to clock hours");

    // --- The daily summary email: each person gets their own team's figures ---------------------
    const mail = async (id: string) => (await q(`select email from "User" where id = $1`, [id]))[0].email.toLowerCase() as string;
    const [managerMail, headMail, partnerMail, adminMail] = await Promise.all([users.manager, users.teamHead, users.partner, users.admin].map(mail));
    const manager = await load(users.manager);
    const schedule = (user: any, input: object) => createReportScheduleForTenant(user, { reportKey: DAY_SUMMARY, frequency: "DAILY", format: "LINK", ...input }) as Promise<any>;
    const says = async (run: () => Promise<unknown>, text: string, label: string) => { await assert.rejects(run, (error: Error) => error instanceof ReportScheduleError && error.userMessage.includes(text), label); checks++; };
    await says(() => schedule(counsellor, { recipients: [managerMail] }), "Only a manager or an admin", "a counsellor can't turn the daily summary on");
    await says(() => schedule(manager, { recipients: [managerMail, partnerMail] }), partnerMail, "a partner login can't get it");
    await says(() => schedule(manager, { recipients: ["someone@smoke.invalid"] }), "someone@smoke.invalid", "nor can someone without an account");
    await says(() => schedule(manager, { format: "XLSX", recipients: [managerMail, headMail] }), "Send a link instead", "a file of one person's view can't go to several managers");
    equal((await schedule(manager, { reportKey: "call_log", format: "XLSX", recipients: [managerMail] })).format, "XLSX", "but it can go to its owner");
    const daily = await schedule(manager, { recipients: [managerMail, headMail, adminMail] });
    await says(() => updateReportScheduleForTenant(manager, daily.id, { format: "PDF" }), "Send a link instead", "nor can it be changed into one later");
    const yesterday = addDays(today, -1);
    const failed = await sendDaySummaries({ ...daily, recipients: [...daily.recipients, partnerMail] }, { subject: "Daily", dates: "", link: "https://crm.invalid/report", period: { from: yesterday, to: yesterday } });
    equal(failed, [partnerMail], "someone who may no longer open the report gets nothing");
    const sent = await q(`select recipient, body from "CommunicationOutbox" where "tenantId" = $1 and "sourceId" = $2`, [tenantId, daily.id]);
    equal(sent.map((row) => row.recipient).sort(), [adminMail, headMail, managerMail].sort(), "one email each");
    const names = new Map((await q(`select id, name from "User" where "tenantId" = $1`, [tenantId])).map((row) => [row.id as string, row.name as string]));
    for (const [address, id, team] of [[managerMail, users.manager, [users.manager, users.c1, users.c2, users.below]], [headMail, users.teamHead, [users.teamHead, users.c1, users.c3]], [adminMail, users.admin, null]] as Array<[string, string, string[] | null]>) {
      const body = sent.find((row) => row.recipient === address)!.body as string;
      const own: any = await getCallReportForTenant(await load(id), DAY_SUMMARY, { ...NO_CALL_FILTERS, from: yesterday, to: yesterday });
      check(body.includes(`Calls: ${own.totals.calls.toLocaleString("en-IN")} `) && body.includes(`Dispositions: ${own.totals.dispositions.toLocaleString("en-IN")} `), `${names.get(id)}: the email has the figures of their own report`);
      if (team) for (const [person, name] of names) if (!team.includes(person)) check(!body.includes(`${name}:`), `${names.get(id)}: ${name} isn't in their email`);
    }

    // --- Somebody whose name is empty: "No name", never their email address --------------------
    await q(`update "User" set name = ' ' where id = $1`, [users.c1]);
    for (const key of ["counsellor_day_summary", "counsellor_performance", "call_log", "disposition_log", "callback_follow_up"] as const) {
      const everything = { ...NO_CALL_FILTERS, ...dates };
      const report = JSON.stringify(await getCallReportForTenant(admin, key, everything, now));
      const records = (await Promise.all(callReportDefinition(key).lists.map((list) => listCallReportRecords(admin, key, everything, { list, pageSize: 100 }, now)))).map((part) => JSON.stringify(part.rows));
      check([report, ...records].some((text) => text.includes("No name")) && ![report, ...records].some((text) => text.includes("@smoke.invalid")), `${key}: a person without a name reads "No name", not their email`);
    }

    for (const list of Object.keys(CALL_LIST_SHOWS)) check(Object.keys(CALL_LIST_SHOWS[list as CallListName].shows)[0] === "all", `${list} starts with everything`);
    console.log(`call-reports-smoke: ${checks} checks passed`);

    // Real responses for tests/fixtures/inbuilt-reports.json.
    if (process.env.CALL_REPORTS_SAMPLES) {
      const samples: Row = {};
      for (const key of CALL_REPORT_KEYS) samples[key] = await getCallReportForTenant(admin, key, { ...NO_CALL_FILTERS, from: addDays(today, -6), to: today }, now);
      writeFileSync(process.env.CALL_REPORTS_SAMPLES, JSON.stringify(samples));
    }
    if (process.env.CALL_REPORTS_TIMING === "1") await timing(q, load, users, outcomes);
  } finally {
    await q(`delete from "TelephonyCallLog" where "tenantId" = $1`, [otherTenantId]).catch(() => undefined);
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).map((row) => row.table_name as string);
    await q(`delete from "StageDefinition" where "opportunityTypeId" in (select id from "OpportunityType" where "tenantId" = $1) and not exists (select 1 from "Opportunity" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = any($1)`, [[tenantId, otherTenantId]]);
  }
}

// About 100,000 calls and 50,000 dispositions over 180 days, for 30 days and for the whole time.
async function timing(q: (sql: string, args?: unknown[]) => Promise<Row[]>, load: (id: string) => Promise<any>, users: Record<string, string>, outcomes: Record<string, string>) {
  await fill(q, { calls: 100_000, dispositions: 50_000, leads: 20_000, days: 180, users: [users.c1, users.c2, users.c3], outcomes: Object.values(outcomes) });
  await q("analyze");
  const now = new Date();
  const today = workspaceDay(now, ZONE);
  const rows: Row[] = [];
  for (const [viewer, id] of [["admin", users.admin], ["manager", users.manager], ["counsellor", users.c1]]) {
    const user = await load(id);
    for (const key of CALL_REPORT_KEYS) {
      const row: Row = { viewer, report: `${callReportDefinition(key).id} ${key}` };
      for (const [name, from] of [["30 days", addDays(today, -29)], ["180 days", addDays(today, -179)]] as const) {
        const filters = { ...NO_CALL_FILTERS, from, to: today };
        let start = performance.now();
        await getCallReportForTenant(user, key, filters, now);
        row[`report, ${name}`] = Math.round(performance.now() - start);
        start = performance.now();
        await listCallReportRecords(user, key, filters, {}, now);
        row[`list, ${name}`] = Math.round(performance.now() - start);
      }
      rows.push(row);
    }
  }
  const counts = (await q(`select (select count(*) from "TelephonyCallLog" where "tenantId" = $1)::int as calls, (select count(*) from "CallDisposition" where "tenantId" = $1)::int as dispositions`, [tenantId]))[0];
  console.log(`Milliseconds with ${counts.calls} calls and ${counts.dispositions} dispositions:`);
  console.table(rows);
}

// ---------------------------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------------------------
type Query = (sql: string, args?: unknown[]) => Promise<Row[]>;

async function seed(q: Query, size: { calls: number; dispositions: number; leads: number }) {
  await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Call reports smoke', now())`, [tenantId]);
  await q(`insert into "TenantConfig" (id, "tenantId", "featureFlags") values ($1, $2, $3) on conflict ("tenantId") do update set "featureFlags" = excluded."featureFlags"`, [randomUUID(), tenantId, JSON.stringify({ timezone: ZONE, timeZone: ZONE, keepMe: { on: true } })]);
  await seedDefaultLeadStatuses(tenantId);
  const teams = { a: randomUUID(), b: randomUUID() };
  // Team a has working hours; team b is measured in clock hours.
  await q(`insert into "Team" (id, "tenantId", name, "workingHours", timezone) values ($1, $2, 'Team A', $3, $4)`, [teams.a, tenantId, JSON.stringify({ days: [], start: "09:00", end: "19:00" }), ZONE]);
  await q(`insert into "Team" (id, "tenantId", name) values ($1, $2, 'Team B')`, [teams.b, tenantId]);
  const person = async (name: string, permissions: object, teamId: string | null = null, managerId: string | null = null) => {
    const [roleId, id] = [randomUUID(), randomUUID()];
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenantId, `Role ${name}`, JSON.stringify(permissions)]);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "teamId", "managerId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, $6, $7, now())`, [id, tenantId, `calls.${name}.${id.slice(0, 6)}@smoke.invalid`, name, roleId, teamId, managerId]);
    return id;
  };
  // above > manager > c1 and c2, c2 > below; c3, teamHead and the rest are beside them.
  const above = await person("above", { recordAccess: "OWN" });
  const manager = await person("manager", { recordAccess: "OWN" }, null, above);
  const c2 = await person("c2", { recordAccess: "OWN" }, teams.b, manager);
  const users = {
    above, manager, c2,
    c1: await person("c1", { recordAccess: "OWN" }, teams.a, manager),
    below: await person("below", { recordAccess: "OWN" }, null, c2),
    c3: await person("c3", { recordAccess: "OWN" }, teams.a),
    teamHead: await person("teamHead", { recordAccess: "TEAM" }, teams.a),
    admin: await person("admin", { recordAccess: "ALL", tenantAdmin: true, isTenantAdmin: true, all: true }),
    partner: await person("partner", { recordAccess: "OWN", isPartnerRole: true }),
    hidden: await person("hidden", { recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden", source: "hidden", city: "hidden" } } }),
  };
  const objects: Record<string, string> = {};
  for (const name of ["lead", "opportunity", "activity"]) { objects[name] = randomUUID(); await q(`insert into "ObjectDefinition" (id, "tenantId", name, label, "updatedAt") values ($1, $2, $3, $3, now())`, [objects[name], tenantId, name]); }
  const typeIds = [randomUUID(), randomUUID()];
  for (const [index, id] of typeIds.entries()) {
    await q(`insert into "OpportunityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, $4, now())`, [id, tenantId, objects.opportunity, `Type ${index + 1}`]);
    for (const [order, name] of ["Enquiry", "Applied", "Offer", "Won", "Lost"].entries()) await q(`insert into "StageDefinition" (id, "tenantId", "opportunityTypeId", name, "order", "isClosed", "isWon", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, now())`, [randomUUID(), tenantId, id, name, order + 1, order > 2, order === 3]);
  }
  await q(`insert into "ActivityType" (id, "tenantId", "objectId", name, "updatedAt") values ($1, $2, $3, 'Call', now())`, [randomUUID(), tenantId, objects.activity]);
  const groupId = randomUUID();
  await q(`insert into "DispositionGroup" (id, "tenantId", name) values ($1, $2, 'Calls')`, [groupId, tenantId]);
  const outcomes = { interested: randomUUID(), notInterested: randomUUID(), noAnswer: randomUUID(), visit: randomUUID(), fees: randomUUID() };
  const outcome = (id: string, name: string, parent: string | null = null) => q(`insert into "DispositionOutcome" (id, "tenantId", "groupId", "parentOutcomeId", name) values ($1, $2, $3, $4, $5)`, [id, tenantId, groupId, parent, name]);
  await outcome(outcomes.interested, "Interested"); await outcome(outcomes.notInterested, "Not interested"); await outcome(outcomes.noAnswer, "Did not pick up");
  await outcome(outcomes.visit, "Wants a visit", outcomes.interested); await outcome(outcomes.fees, "Fees too high", outcomes.notInterested);
  await q(`insert into "DispositionField" (id, "tenantId", key, label, type, "targetEntity", "targetField") values ($1, $3, 'city', 'City', 'TEXT', 'LEAD', 'city'), ($2, $3, 'budget', 'Budget', 'TEXT', null, null)`, [randomUUID(), randomUUID(), tenantId]);
  await fill(q, { ...size, days: 60, users: [users.c1, users.c2, users.c3, users.manager, users.above, users.below], outcomes: Object.values(outcomes) });
  await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'Call reports smoke, other workspace', now())`, [otherTenantId]);
  await q(`insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "startedAt") select gen_random_uuid(), $1, 'plivo', $1 || n, 'OUTBOUND', 'completed', 90, $2, now() - interval '1 day' from generate_series(1, 7) n`, [otherTenantId, users.below]);
  return { teams, users, typeIds, outcomes };
}

// Leads, deals, calls, dispositions and their changes, spread by a hash of their number, so every
// run has the same shape.
async function fill(q: Query, size: { calls: number; dispositions: number; leads: number; days: number; users: string[]; outcomes: string[] }) {
  const tag = randomUUID().slice(0, 8);
  const pick = (salt: string, of: number | string) => `(abs(hashtext('${salt}' || n::text)) % (${of}))`;
  const past = (salt: string, days: number) => `now() - make_interval(secs => ${pick(salt, days * 86_400)})`;
  await q(
    `insert into "Lead" (id, "tenantId", "objectId", name, status, source, phone, "ownerId", "createdAt", "updatedAt")
     select gen_random_uuid()::text, $1, (select id from "ObjectDefinition" where "tenantId" = $1 and name = 'lead' limit 1), 'Lead ${tag} ' || n,
            (array['NEW','CONTACTED','QUALIFIED','CONTACTED','CONVERTED','LOST'])[1 + ${pick("status", 6)}], (array['Website','Walk-in',null,'Partner'])[1 + ${pick("source", 4)}], '+9190000' || lpad(n::text, 5, '0'),
            ($2::text[])[1 + ${pick("owner", "array_length($2::text[], 1)")}], ${past("created", size.days)}, now()
     from generate_series(1, $3::int) n`, [tenantId, size.users, size.leads]);
  await q(
    `with leads as (select id, "ownerId", "createdAt", row_number() over (order by name) as n from "Lead" where "tenantId" = $1 and name like 'Lead ${tag} %'),
     stages as (select id, "opportunityTypeId", "order" from "StageDefinition" where "tenantId" = $1),
     types as (select id, row_number() over (order by name) as t from "OpportunityType" where "tenantId" = $1)
     insert into "Opportunity" (id, "tenantId", "objectId", title, "leadId", "ownerId", "opportunityTypeId", "stageId", "createdAt", "updatedAt")
     select gen_random_uuid()::text, $1, (select id from "ObjectDefinition" where "tenantId" = $1 and name = 'opportunity' limit 1), 'Deal ' || n, leads.id, leads."ownerId", types.id, stages.id, leads."createdAt", now()
     from leads join types on types.t = 1 + ${pick("type", 2)} join stages on stages."opportunityTypeId" = types.id and stages."order" = 1 where n % 2 = 0`, [tenantId]);
  // Lead 1 in 6 never gets a call; some calls hang on the opportunity only, some on nobody or no lead.
  await q(
    `with leads as (select lead.id, lead."ownerId", lead."createdAt", lead.phone, deal.id as deal, row_number() over (order by lead.name) as k from "Lead" lead left join "Opportunity" deal on deal."leadId" = lead.id where lead."tenantId" = $1 and lead.name like 'Lead ${tag} %'),
     made as (select n, 1 + ${pick("lead", "$3::int")} as k, ${pick("status", 10)} as s, ${pick("direction", 4)} = 0 as inbound, ${pick("person", 12)} as p, ${pick("duration", 400)} as length, ${past("at", size.days)} as at, ${pick("link", 5)} as link from generate_series(1, $2::int) n)
     insert into "TelephonyCallLog" (id, "tenantId", provider, "callId", direction, status, duration, "agentId", "leadId", "opportunityId", "fromNumber", "toNumber", "recordingUrl", metadata, "startedAt", "endedAt")
     select gen_random_uuid(), $1, 'plivo', '${tag}-' || n, case when inbound then 'INBOUND' else 'OUTBOUND' end,
            (array['completed','completed','completed','completed','completed','no-answer','missed','busy','failed','ringing'])[1 + s], case when s < 4 then length + 1 when s = 4 then 0 end,
            case when p = 0 then null when p = 1 then ($4::text[])[1 + ${pick("other", "array_length($4::text[], 1)")}] else leads."ownerId" end,
            case when link = 0 then null else leads.id::uuid end, case when link = 0 then leads.deal::uuid end,
            case when inbound then leads.phone else '+911140000000' end, case when inbound then '+911140000000' else leads.phone end,
            case when link = 1 then 'https://recording.invalid/' || n end, case when n % 25 = 0 then jsonb_build_object('voiceBotCallId', n::text) else '{}'::jsonb end,
            at, at + make_interval(secs => case when s < 4 then length + 11 else 20 end)
     from made join leads on leads.k = made.k and leads.k % 6 <> 0`, [tenantId, size.calls, size.leads, size.users]);
  // Half are linked to a call, the rest stand alone; a third promise a callback, some with a task.
  await q(
    `with calls as (select id, "leadId"::text as lead, "opportunityId"::text as deal, "agentId", "startedAt", coalesce(duration, 0) as length, row_number() over (order by "callId") as k from "TelephonyCallLog" where "tenantId" = $1 and "callId" like '${tag}-%' and "agentId" is not null and not metadata ? 'voiceBotCallId'),
     made as (select n, 1 + ${pick("call", "(select count(*)::int from calls)")} as k, ${pick("callback", 3)} = 0 as promised, ${past("alone", size.days)} as alone from generate_series(1, $2::int) n)
     insert into "CallDisposition" (id, "tenantId", "callLogId", "leadId", "opportunityId", "dispositionOutcomeId", "interestLevel", "reasonLost", notes, "nextAction", "callbackAt", "createdBy", "createdAt", "fieldValues")
     select gen_random_uuid()::text, $1, case when n % 2 = 0 then calls.id end, calls.lead, case when calls.lead is null then calls.deal end, case when n % 20 = 0 then null else ($3::text[])[1 + ${pick("outcome", "array_length($3::text[], 1)")}] end,
            (array['HOT','WARM','COLD',null])[1 + ${pick("interest", 4)}], case when n % 9 = 0 then 'Joined elsewhere' end, E'From: +919000000001\\nSpoke about fees', 'Call again',
            case when promised then x.at + make_interval(mins => 60 + ${pick("wait", 6 * 1440)}) end, calls."agentId", x.at, jsonb_build_object('city', 'Pune', 'budget', '5 lakh')
     from made join calls on calls.k = made.k
     cross join lateral (select case when n % 2 = 0 then least(now(), calls."startedAt" + make_interval(secs => calls.length + 40)) else alone end as at) x`, [tenantId, size.dispositions, size.outcomes]);
  await q(
    `with promised as (select id, "leadId", "createdBy", "callbackAt", row_number() over (order by "createdAt", id) as n from "CallDisposition" where "tenantId" = $1 and "callbackAt" is not null and "taskId" is null and "leadId" is not null),
     tasks as (insert into "Task" (id, "tenantId", title, "ownerId", "leadId", "dueAt", status, "completedAt", "updatedAt")
       select 'smoke-' || id, $1, 'Call back', "createdBy", "leadId", "callbackAt", case when n % 8 = 0 and "callbackAt" < now() then 'COMPLETED' else 'OPEN' end, case when n % 8 = 0 and "callbackAt" < now() then least(now(), "callbackAt" + make_interval(mins => (n % 60)::int)) end, now() from promised where n % 4 = 0 returning id)
     select count(*) from tasks`, [tenantId]);
  await q(`update "CallDisposition" d set "taskId" = 'smoke-' || d.id where d."tenantId" = $1 and exists (select 1 from "Task" t where t.id = 'smoke-' || d.id)`, [tenantId]);
  // Deals move along; the last move is where the deal is now.
  await q(
    `with deals as (select o.id, o."ownerId", o."opportunityTypeId" as type, o."createdAt", row_number() over (order by o.id) as n from "Opportunity" o join "Lead" l on l.id = o."leadId" where o."tenantId" = $1 and l.name like 'Lead ${tag} %'),
     moves as (select deals.*, step, 1 + step as old, case when step = 3 and n % 2 = 0 then 5 else 2 + step end as new, "createdAt" + (now() - "createdAt") * (step + 1) / 5 as at from deals cross join generate_series(0, 3) step where step < n % 5)
     insert into "OpportunityStageHistory" (id, "tenantId", "opportunityId", "fromStageId", "toStageId", "changedById", "changedAt")
     select gen_random_uuid()::text, $1, moves.id, f.id, t.id, moves."ownerId", moves.at
     from moves join "StageDefinition" f on f."opportunityTypeId" = moves.type and f."order" = least(moves.old, 3) join "StageDefinition" t on t."opportunityTypeId" = moves.type and t."order" = moves.new`, [tenantId]);
  await q(
    `update "Opportunity" o set "stageId" = last."toStageId", "closedAt" = case when s."isClosed" then last."changedAt" end
     from (select distinct on ("opportunityId") "opportunityId", "toStageId", "changedAt" from "OpportunityStageHistory" where "tenantId" = $1 order by "opportunityId", "changedAt" desc) last join "StageDefinition" s on s.id = last."toStageId"
     where o.id = last."opportunityId" and o."tenantId" = $1`, [tenantId]);
  await q(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, "createdAt")
     select gen_random_uuid()::text, $1, "ownerId", 'UPDATE', 'LEAD', id, jsonb_build_object('status', 'NEW'), jsonb_build_object('status', status), "createdAt" + (now() - "createdAt") * (abs(hashtext(id)) % 100) / 100
     from "Lead" where "tenantId" = $1 and name like 'Lead ${tag} %' and status <> 'NEW'`, [tenantId]);
}

// With the tenant context a request has, so it also runs with ENFORCE_TENANT_RLS=true.
runWithTenantContext({ tenantId, userId: null, roleId: null }, main)
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
