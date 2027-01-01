import { query } from "@/lib/db/query";
import { deniedTypeIds } from "@/lib/template-actions";
import type { CallReportKey } from "@/lib/call-report-keys";
import { isTalkTimeOnly } from "@/lib/server/reports/calls/definitions";
import { callbackMeasures, callMeasures, dispositionMeasures, listConditions } from "@/lib/server/reports/calls/facts";
import { CallSql, countBy, countWhere, loadFollowUpLimits, type Breakdown, type CallEnv, type Measures } from "@/lib/server/reports/calls/query";
import { loadFirstResponses, loadWorkingHoursByUser, measureFirstResponses, isLateResponse } from "@/lib/server/reports/first-response";
import { addDays, daysBetween } from "@/lib/server/reports/period";
import { oneSpelling } from "@/lib/source-match";

// The twelve call, disposition and counsellor reports (docs/crm/modules/reports-analytics.md,
// CP1–CP12). Each returns plain numbers; src/lib/call-report-presentation.ts lays them out.

type Row = Record<string, any>;

// ---------------------------------------------------------------------------------------------
// Names and rows
// ---------------------------------------------------------------------------------------------
async function people(env: CallEnv, ids: Iterable<string>) {
  const wanted = [...new Set(ids)].filter(Boolean);
  if (!wanted.length) return new Map<string, { name: string; teamId: string | null; team: string | null }>();
  const rows = await query<any>(
    `select member.id, coalesce(nullif(btrim(member.name), ''), 'No name') as name, member."teamId"::text as "teamId", team.name as team
     from "User" member left join "Team" team on team.id = member."teamId" and team."tenantId" = member."tenantId"
     where member."tenantId" = $1 and member.id = any($2::text[])`,
    [env.tenantId, wanted],
  );
  return new Map(rows.map((row) => [row.id as string, { name: row.name, teamId: row.teamId, team: row.team }]));
}

async function teams(env: CallEnv, ids: Iterable<string>) {
  const wanted = [...new Set(ids)].filter(Boolean);
  if (!wanted.length) return new Map<string, string>();
  const rows = await query<any>(`select id::text as id, name from "Team" where "tenantId" = $1 and id::text = any($2::text[])`, [env.tenantId, wanted]);
  return new Map(rows.map((row) => [row.id as string, row.name as string]));
}

export async function outcomeNames(tenantId: string) {
  const rows = await query<any>(`select id, name from "DispositionOutcome" where "tenantId" = $1`, [tenantId]);
  return new Map(rows.map((row) => [row.id as string, row.name as string]));
}

export async function typeNames(env: Pick<CallEnv, "tenantId" | "user">) {
  const denied = new Set(deniedTypeIds(env.user as any, "opportunities", "view"));
  const rows = await query<any>(`select id, name from "OpportunityType" where "tenantId" = $1 order by "order", name`, [env.tenantId]);
  return new Map(rows.filter((row) => !denied.has(row.id)).map((row) => [row.id as string, row.name as string]));
}

const zeros = (measures: Measures) => Object.fromEntries(Object.keys(measures).map((name) => [name, 0]));

type Part = { data: Breakdown<any>; measures: Measures };

// People, teams and days with every part's figures side by side; someone missing from a part has 0.
async function rowsOf(env: CallEnv, parts: Part[], also: Iterable<string> = []) {
  const ids = new Set<string>(also);
  const teamIds = new Set<string>();
  const days = new Set<string>();
  for (const { data } of parts) {
    for (const id of data.people.keys()) ids.add(id);
    for (const id of data.teams.keys()) teamIds.add(id);
    for (const day of data.days.keys()) days.add(day);
  }
  const [names, teamLabels] = await Promise.all([people(env, ids), teams(env, teamIds)]);
  const figures = (pick: (data: Breakdown<any>) => Row | undefined) => Object.assign({}, ...parts.map(({ data, measures }) => pick(data) ?? zeros(measures)));
  return {
    totals: Object.assign({}, ...parts.map(({ data }) => data.total)) as Row,
    people: [...ids].map((id): Row => ({ personId: id || null, person: id ? names.get(id)?.name ?? "Former user" : "Nobody", team: names.get(id)?.team ?? null, ...figures((data) => data.people.get(id)) }))
      .sort((a, b) => Number(!a.personId) - Number(!b.personId) || String(a.person).localeCompare(String(b.person))),
    teams: [...teamIds].map((id): Row => ({ teamId: id || null, team: id ? teamLabels.get(id) ?? "Former team" : "No team", ...figures((data) => data.teams.get(id)) }))
      .sort((a, b) => Number(!a.teamId) - Number(!b.teamId) || String(a.team).localeCompare(String(b.team))),
    days: [...days].sort().reverse().map((day): Row => ({ day, ...figures((data) => data.days.get(day)) })),
  };
}

const callCounts = async (env: CallEnv): Promise<Part> => {
  const sql = new CallSql(env);
  await sql.addCalls();
  const measures = callMeasures(env);
  return { data: await countBy(sql, "calls", measures), measures };
};
const dispositionCounts = async (env: CallEnv): Promise<Part> => {
  const sql = new CallSql(env);
  await sql.addDispositions();
  const measures = dispositionMeasures(env);
  return { data: await countBy(sql, "dispositions", measures), measures };
};
const callbackCounts = async (env: CallEnv): Promise<Part> => {
  const sql = new CallSql(env);
  await sql.addCallbacks();
  const measures = callbackMeasures(env);
  return { data: await countBy(sql, "callbacks", measures), measures };
};

// Whether the length on these calls is talk time: only when every connected call is from a provider
// whose duration is known to leave ringing out.
async function callLength(env: CallEnv) {
  const sql = new CallSql(env);
  await sql.addCalls();
  const rows = await sql.run<{ provider: string }>(`select distinct lower(f.provider) as provider from calls f where f.connected`);
  return { talkTimeOnly: isTalkTimeOnly(rows.map((row) => row.provider)), providers: rows.map((row) => row.provider) };
}

// ---------------------------------------------------------------------------------------------
// Working time (owner decision): from the first to the last call or disposition of each day. The
// Online and Break switch isn't used, and a missed incoming call isn't work.
// ---------------------------------------------------------------------------------------------
type Work = { days: number; seconds: number; longestGapSeconds: number | null; calls: number; firstAt: string; lastAt: string; firstCallAt: string | null; lastCallAt: string | null };

async function workingTime(env: CallEnv) {
  // Every call and disposition of the day, whatever the direction, outcome, source or type filter:
  // a gap is only a gap when the person did nothing at all.
  const sql = new CallSql({ ...env, filters: { ...env.filters, direction: null, outcomeId: null, source: null, typeId: null, hour: null, weekday: null } });
  await sql.addCalls();
  await sql.addDispositions();
  sql.add("work", `
    select person, day, at, ended, true as call from calls where person is not null and (not incoming or connected)
    union all select person, day, at, at, false from dispositions where person is not null`);
  sql.add("spaced", `select work.*, at - max(ended) over (partition by person, day order by at, ended rows between unbounded preceding and 1 preceding) as gap from work`);
  sql.add("shifts", `
    select person, day, min(at) as first, max(ended) as last, min(at) filter (where call) as "firstCall", max(at) filter (where call) as "lastCall",
           max(greatest(gap, interval '0')) as gap, count(*) filter (where call)::int as calls
    from spaced group by person, day`);
  const rows = await sql.run<any>(`
    select grouping(person) as "noPerson", grouping(day) as "noDay", person, to_char(day, 'YYYY-MM-DD') as day, count(*)::int as days,
           coalesce(sum(extract(epoch from last - first)), 0)::float8 as seconds, extract(epoch from max(gap))::float8 as "longestGapSeconds", coalesce(sum(calls), 0)::int as calls,
           min(first) as "firstAt", max(last) as "lastAt", min("firstCall") as "firstCallAt", max("lastCall") as "lastCallAt"
    from shifts group by grouping sets ((), (person), (day))`);
  const read = (row: any): Work => ({ days: row.days, seconds: row.seconds, longestGapSeconds: row.longestGapSeconds, calls: row.calls, firstAt: row.firstAt, lastAt: row.lastAt, firstCallAt: row.firstCallAt, lastCallAt: row.lastCallAt });
  const result = { total: null as Work | null, people: new Map<string, Work>(), days: new Map<string, Work>() };
  for (const row of rows) {
    if (Number(row.noPerson) === 0) result.people.set(row.person, read(row));
    else if (Number(row.noDay) === 0) result.days.set(row.day, read(row));
    else if (row.days) result.total = read(row);
  }
  return result;
}

const workRow = (work: Work | null | undefined) => ({
  workDays: work?.days ?? 0,
  workSeconds: work?.seconds ?? null,
  // Under an hour of work says nothing about pace.
  callsPerHour: work && work.seconds >= 3600 ? work.calls / (work.seconds / 3600) : null,
  longestGapSeconds: work?.longestGapSeconds ?? null,
  firstCallAt: work?.firstCallAt ?? null,
  lastCallAt: work?.lastCallAt ?? null,
});

// People who called or logged a disposition in the 30 days before the period ends, so a manager
// also sees the counsellor who did nothing today.
async function recentCallers(env: CallEnv) {
  if (!env.manager) return [];
  const to = env.filters.to ?? env.today;
  const sql = new CallSql({ ...env, filters: { ...env.filters, from: addDays(to, -29), to, direction: null, outcomeId: null, source: null, typeId: null } });
  await sql.addCalls();
  await sql.addDispositions();
  const rows = await sql.run<{ id: string }>(`select id from "User" where "tenantId" = ${sql.tenant} and coalesce(status, 'ACTIVE') = 'ACTIVE' and id in (select person from calls union select person from dispositions)`);
  return rows.map((row) => row.id);
}

// ---------------------------------------------------------------------------------------------
// The reports
// ---------------------------------------------------------------------------------------------
async function daySummary(env: CallEnv) {
  const [calls, dispositions, callbacks, work, recent, length] = await Promise.all([callCounts(env), dispositionCounts(env), callbackCounts(env), workingTime(env), recentCallers(env), callLength(env)]);
  const rows = await rowsOf(env, [calls, dispositions, callbacks], recent);
  return {
    ...length,
    totals: { ...rows.totals, ...workRow(work.total) },
    people: rows.people.map((row) => ({ ...row, ...workRow(work.people.get(row.personId ?? "")) })),
    teams: rows.teams,
    days: rows.days.map((row) => ({ ...row, ...workRow(work.days.get(row.day)) })),
  };
}

const movedMeasures = { movedForward: "count(distinct f.lead)::int" } satisfies Measures;
const dealMeasures = { won: countWhere("f.won"), lost: countWhere("not f.won") } satisfies Measures;

/** How quickly each person's new leads (created in the period) got a first response. */
export async function firstResponsesByOwner(env: CallEnv) {
  const sql = new CallSql(env);
  await sql.addLeads();
  const where = sql.dates(`led."createdAt"`);
  const [leads, responses] = await Promise.all([
    sql.run<{ id: string; ownerId: string | null; createdAt: string }>(`select led.id, led.person as "ownerId", led."createdAt" from led${where.length ? ` where ${where.join(" and ")}` : ""}`),
    loadFirstResponses(env.user as any, { from: env.filters.from, to: env.filters.to, ownerIds: env.filters.ownerIds, teamId: env.filters.teamId }),
  ]);
  const owners = await query<{ id: string; teamId: string | null }>(`select id, "teamId"::text as "teamId" from "User" where "tenantId" = $1`, [env.tenantId]);
  const measured = measureFirstResponses(leads, { responses, hoursByUser: await loadWorkingHoursByUser(env.tenantId, owners) }, env.now);
  const read = (chosen: typeof leads) => {
    const waits = chosen.map((lead) => measured.waits.get(lead.id)!);
    const answered = waits.filter((wait) => wait.responded);
    return {
      newLeads: chosen.length,
      firstResponseMinutes: answered.length ? answered.reduce((total, wait) => total + wait.minutes, 0) / answered.length : null,
      lateFirstResponses: waits.filter((wait) => isLateResponse(wait.minutes, env.settings.firstResponseMinutes)).length,
    };
  };
  const byOwner = Map.groupBy(leads, (lead) => lead.ownerId ?? "");
  return { info: measured.info, total: read(leads), people: new Map([...byOwner].map(([id, owned]) => [id, read(owned)])) };
}

async function performance(env: CallEnv) {
  const { from, to } = env.filters;
  const length = from && to ? daysBetween(from, to) + 1 : 0;
  const before: CallEnv | null = from && to ? { ...env, filters: { ...env.filters, from: addDays(from, -length), to: addDays(from, -1) } } : null;
  const sales = async () => {
    const sql = new CallSql(env);
    await sql.addSales();
    const deals = await countBy(sql, "deals", dealMeasures);
    const again = new CallSql(env);
    await again.addSales();
    return [{ data: await countBy(again, "moved", movedMeasures), measures: movedMeasures }, { data: deals, measures: dealMeasures }] as Part[];
  };
  const [calls, dispositions, callbacks, sold, responses, lengths, calls0, dispositions0] = await Promise.all([
    callCounts(env), dispositionCounts(env), callbackCounts(env), sales(), firstResponsesByOwner(env), callLength(env),
    before ? callCounts(before) : null, before ? dispositionCounts(before) : null,
  ]);
  const rows = await rowsOf(env, [calls, dispositions, callbacks, ...sold], responses.people.keys());
  const none = { newLeads: 0, firstResponseMinutes: null, lateFirstResponses: 0 };
  const list = rows.people
    .map((row): Row => ({
      ...row, ...(responses.people.get(row.personId ?? "") ?? none),
      ...(before ? { previousCalls: calls0!.data.people.get(row.personId ?? "")?.calls ?? 0, previousConnected: calls0!.data.people.get(row.personId ?? "")?.connected ?? 0, previousFinished: calls0!.data.people.get(row.personId ?? "")?.finished ?? 0, previousTalkSeconds: calls0!.data.people.get(row.personId ?? "")?.talkSeconds ?? 0, previousDispositions: dispositions0!.data.people.get(row.personId ?? "")?.dispositions ?? 0 } : {}),
    }))
    // Someone who only owns old records and did nothing in these dates isn't a row here.
    .filter((row) => ["calls", "dispositions", "due", "movedForward", "won", "lost", "newLeads", "previousCalls", "previousDispositions"].some((name) => Number(row[name] ?? 0) > 0));
  const working = list.filter((row) => row.personId && (row.calls > 0 || row.dispositions > 0));
  const average = (name: string) => working.reduce((total, row) => total + Number(row[name] ?? 0), 0) / working.length;
  const measured = ["calls", "made", "received", "connected", "finished", "good", "talkSeconds", "leadsCalled", "dispositions", "followUpsSet", "due", "onTime", "missed", "movedForward", "won", "lost"];
  return {
    ...lengths,
    totals: { ...rows.totals, ...responses.total, ...(before ? { previousCalls: calls0!.data.total.calls, previousConnected: calls0!.data.total.connected, previousFinished: calls0!.data.total.finished, previousTalkSeconds: calls0!.data.total.talkSeconds, previousDispositions: dispositions0!.data.total.dispositions } : {}) },
    people: list,
    teams: rows.teams,
    previousPeriod: before ? { from: before.filters.from, to: before.filters.to } : null,
    // The comparison with colleagues is for managers only (owner decision Q4).
    average: env.manager && working.length > 1 ? { people: working.length, ...Object.fromEntries(measured.map((name) => [name, average(name)])) } : null,
    firstResponse: responses.info,
  };
}

async function callLog(env: CallEnv) {
  const [calls, length] = await Promise.all([callCounts(env), callLength(env)]);
  const rows = await rowsOf(env, [calls]);
  return { ...length, totals: rows.totals, people: rows.people, teams: rows.teams, days: rows.days };
}

async function byHour(env: CallEnv) {
  const count = async () => {
    const sql = new CallSql(env);
    await sql.addCalls();
    sql.add("clocked", `select extract(hour from f.at at time zone ${sql.zone})::int as hour, extract(dow from f.at at time zone ${sql.zone})::int as weekday, f.finished, f.connected, f.seconds, f.incoming, f.disposed from calls f`);
    return sql.run<any>(`
      select grouping(f.hour) as "noHour", grouping(f.weekday) as "noWeekday", f.hour, f.weekday, count(*)::int as calls, ${countWhere("f.finished")} as finished, ${countWhere(listConditions(env).calls.connected)} as connected
      from clocked f group by grouping sets ((f.hour, f.weekday), (f.hour), (f.weekday))`);
  };
  const [calls, cells] = await Promise.all([callCounts(env), count()]);
  const rows = await rowsOf(env, [calls]);
  const pick = (hour: boolean, weekday: boolean) => cells.filter((row) => (Number(row.noHour) === 0) === hour && (Number(row.noWeekday) === 0) === weekday)
    .map(({ hour: at, weekday: on, calls: total, finished, connected }) => ({ ...(hour ? { hour: at } : {}), ...(weekday ? { weekday: on } : {}), calls: total, finished, connected }));
  return {
    totals: rows.totals, people: rows.people, teams: rows.teams,
    hours: pick(true, false).sort((a: Row, b: Row) => a.hour - b.hour),
    // From Monday, as the working week runs.
    weekdays: pick(false, true).sort((a: Row, b: Row) => ((a.weekday + 6) % 7) - ((b.weekday + 6) % 7)),
    cells: pick(true, true),
  };
}

async function dispositionSummary(env: CallEnv) {
  const counted = async <T extends Row>(select: string) => {
    const sql = new CallSql(env);
    await sql.addDispositions({ type: true });
    return sql.run<T>(select.replaceAll("$tenant", () => sql.tenant));
  };
  const lead = `left join "Lead" lead on lead.id = f.lead and lead."tenantId" = $tenant`;
  const [totals, outcomes, person, source, type, interest, lost, names, types] = await Promise.all([
    dispositionCounts(env),
    counted(`select f.outcome, f."subOutcome", count(*)::int as count, count(distinct f.lead)::int as leads from dispositions f group by grouping sets ((f.outcome, f."subOutcome"), (f.outcome)) having grouping(f."subOutcome") = 1 or f."subOutcome" is not null`),
    counted(`select f.person, f.outcome, count(*)::int as count from dispositions f group by 1, 2`),
    env.sourceHidden ? Promise.resolve([]) : counted(`select coalesce(btrim(lead.source), '') as source, f.outcome, count(*)::int as count from dispositions f ${lead} group by 1, 2`),
    counted(`select f.type, f.outcome, count(*)::int as count from dispositions f group by 1, 2`),
    counted(`select f.interest, count(*)::int as count from dispositions f where f.interest is not null group by 1`),
    counted(`select f."lostReason" as reason, count(*)::int as count from dispositions f where f."lostReason" is not null group by 1 order by 2 desc, 1`),
    outcomeNames(env.tenantId), typeNames(env),
  ]);
  const rows = await rowsOf(env, [totals]);
  // "Website" and "website" are one source, under the spelling used most.
  const spelling = oneSpelling(source.map((cell) => cell.source), source.map((cell) => cell.count));
  const bySource = [...Map.groupBy(source, (cell) => JSON.stringify([spelling(cell.source), cell.outcome])).values()].map((same): Row => ({ source: spelling(same[0].source), outcome: same[0].outcome, count: same.reduce((total, cell) => total + cell.count, 0) }));
  const label = (id: string | null) => (id ? names.get(id) ?? "Removed outcome" : "No outcome chosen");
  const list = outcomes.filter((row) => !row.subOutcome).map((row) => ({ outcomeId: row.outcome, outcome: label(row.outcome), count: row.count, leads: row.leads }))
    .sort((a, b) => b.count - a.count || a.outcome.localeCompare(b.outcome));
  // One row per group with a count for each outcome.
  const matrix = (cells: Row[], group: string, named: (value: string | null) => Row) => [...Map.groupBy(cells, (cell) => cell[group] as string | null)].map(([value, own]): Row => ({
    ...named(value), count: own.reduce((total, cell) => total + cell.count, 0), byOutcome: Object.fromEntries(own.map((cell) => [cell.outcome ?? "", cell.count])),
  })).sort((a, b) => b.count - a.count);
  const personName = new Map(rows.people.map((row) => [row.personId, row.person]));
  return {
    totals: { ...rows.totals, outcomes: list.length },
    outcomes: list,
    subOutcomes: outcomes.filter((row) => row.subOutcome).map((row) => ({ outcomeId: row.outcome, subOutcomeId: row.subOutcome, outcome: label(row.outcome), subOutcome: label(row.subOutcome), count: row.count, leads: row.leads })).sort((a, b) => b.count - a.count),
    people: matrix(person, "person", (id) => ({ personId: id, person: personName.get(id) ?? "Nobody" })),
    teams: rows.teams,
    sources: env.sourceHidden ? null : matrix(bySource, "source", (value) => ({ source: value || null })),
    types: matrix(type, "type", (id) => ({ typeId: id && types.has(id) ? id : null, type: id ? types.get(id) ?? "A type you can't see" : "No opportunity" })),
    interest: ["HOT", "WARM", "COLD"].map((level) => ({ interest: level, count: interest.find((row) => row.interest === level)?.count ?? 0 })).filter((row) => row.count > 0),
    lostReasons: lost,
  };
}

async function dispositionLog(env: CallEnv) {
  const rows = await rowsOf(env, [await dispositionCounts(env)]);
  return { totals: rows.totals, people: rows.people, teams: rows.teams, days: rows.days };
}

async function gaps(env: CallEnv) {
  return rowsOf(env, await Promise.all([callCounts(env), dispositionCounts(env)]));
}

async function coverage(env: CallEnv) {
  const is = listConditions(env).coverage;
  const age = (column: string, sql: CallSql) => `(${sql.today} - ${sql.day(column)})`;
  const count = async (group: "people" | "stage") => {
    const sql = new CallSql(env);
    await sql.addCoverage();
    const measures = {
      leads: countWhere(is.all), neverCalled: countWhere(is.never_called), neverConnected: countWhere(is.never_connected), notFollowedUp: countWhere(is.not_followed_up), callbackMissed: countWhere(is.callback_missed),
      averageAgeDays: `avg(${age(`f."assignedAt"`, sql)})::float8`,
      oldestNeverCalledDays: `max(${age(`f."assignedAt"`, sql)}) filter (where ${is.never_called})::int`,
    } satisfies Measures;
    if (group === "people") return { data: await countBy(sql, "coverage", measures), measures } as Part;
    return sql.run<any>(`select crm_lead_status_key(f.status) as key, min(f.stage) as stage, min(f."limitDays")::int as "limitDays", ${Object.entries(measures).map(([name, value]) => `${value} as "${name}"`).join(", ")} from coverage f group by 1`);
  };
  const [counts, stages] = await Promise.all([count("people") as Promise<Part>, count("stage") as Promise<Row[]>]);
  const rows = await rowsOf(env, [counts]);
  const order = new Map(env.stages.map((stage, index) => [stage.key, index]));
  return {
    totals: rows.totals, people: rows.people, teams: rows.teams,
    stages: stages.sort((a, b) => (order.get(a.key) ?? 99) - (order.get(b.key) ?? 99)),
    limits: env.stages.map(({ label, days }) => ({ stage: label, days })), followUpDays: (await loadFollowUpLimits(env)).basis,
  };
}

async function attempts(env: CallEnv) {
  const is = listConditions(env).attempts;
  const measures = {
    leads: countWhere(is.all), reached: countWhere(is.reached), givenUp: countWhere(is.given_up), trying: countWhere(is.trying),
    averageAttempts: `(avg(f.attempts) filter (where ${is.reached}))::float8`, attemptsWhenGivenUp: `(avg(f.attempts) filter (where ${is.given_up}))::float8`,
  } satisfies Measures;
  const add = async () => { const sql = new CallSql(env); await sql.addAttempts(); return sql; };
  const [counts, buckets] = await Promise.all([
    add().then((sql) => countBy(sql, "attempts", measures)),
    add().then((sql) => sql.run<any>(`select least(f.attempts, 6)::int as attempts, count(*)::int as leads, ${countWhere(is.reached)} as reached, ${countWhere(is.given_up)} as "givenUp", ${countWhere(is.trying)} as trying from attempts f group by 1 order by 1`)),
  ]);
  const rows = await rowsOf(env, [{ data: counts, measures }]);
  return { totals: rows.totals, people: rows.people, teams: rows.teams, buckets, followUpDays: (await loadFollowUpLimits(env)).basis };
}

async function callbacks(env: CallEnv) {
  const rows = await rowsOf(env, [await callbackCounts(env)]);
  return { totals: rows.totals, people: rows.people, teams: rows.teams, days: rows.days };
}

async function missed(env: CallEnv) {
  const is = listConditions(env).missed;
  const back = `extract(epoch from f."calledBackAt" - f.at) / 60`;
  const measures = {
    missedCalls: countWhere(is.all), calledBack: countWhere(is.called_back), gotThrough: countWhere(is.got_through), waiting: countWhere(is.waiting),
    // The middle value: one call returned after a weekend would swamp an average.
    minutesToCallBack: `(percentile_cont(0.5) within group (order by ${back}) filter (where ${is.called_back}))::float8`,
    withinHour: countWhere(`${is.called_back} and ${back} <= 60`),
  } satisfies Measures;
  const sql = new CallSql(env);
  await sql.addMissed();
  const rows = await rowsOf(env, [{ data: await countBy(sql, "missed", measures), measures }]);
  return { totals: rows.totals, people: rows.people, teams: rows.teams, days: rows.days };
}

async function results(env: CallEnv) {
  const is = listConditions(env).results;
  const days = (column: string) => `(avg(extract(epoch from f."${column}" - f.at)) / 86400)::float8`;
  const select = `count(*)::int as leads, ${countWhere(is.moved)} as moved, ${countWhere(is.won)} as won, ${countWhere(is.lost)} as lost, ${days("movedAt")} as "daysToMove", ${days("wonAt")} as "daysToWin"`;
  const sql = new CallSql(env);
  await sql.addResults();
  const [rows, names] = await Promise.all([
    sql.run<any>(`select grouping(f.outcome) as "noOutcome", f.outcome as "outcomeId", ${select} from results f group by grouping sets ((), (f.outcome))`),
    outcomeNames(env.tenantId),
  ]);
  const clean = ({ noOutcome: _group, ...row }: any) => row;
  return {
    totals: clean(rows.find((row) => Number(row.noOutcome) === 1) ?? { leads: 0, moved: 0, won: 0, lost: 0, daysToMove: null, daysToWin: null }),
    outcomes: rows.filter((row) => Number(row.noOutcome) === 0).map((row): Row => ({ ...clean(row), outcome: names.get(row.outcomeId) ?? "Removed outcome" })).sort((a, b) => b.leads - a.leads),
  };
}

export const CALL_REPORT_BUILDERS: Record<CallReportKey, (env: CallEnv) => Promise<Row>> = {
  counsellor_day_summary: daySummary,
  counsellor_performance: performance,
  call_log: callLog,
  calls_by_hour: byHour,
  disposition_summary: dispositionSummary,
  disposition_log: dispositionLog,
  call_disposition_gaps: gaps,
  lead_coverage: coverage,
  call_attempts: attempts,
  callback_follow_up: callbacks,
  missed_calls: missed,
  disposition_results: results,
};
